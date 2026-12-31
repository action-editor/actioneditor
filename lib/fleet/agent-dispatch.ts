/**
 * Due-check + pin/kick/unpin for fleet_agent_schedules.
 * The box stays idle unless at least one enabled row is due this slot.
 */

import {
	filterAgentTools,
} from "@/lib/fleet/agent-allowlist";
import { isScheduleDue } from "@/lib/fleet/cron-schedule";
import { machinesStillThere } from "@/lib/fleet/job-offer";
import { pickQwen9ChromeBox } from "@/lib/fleet/qwen9-chat";
import { completeChromeQwen9, FleetOpError } from "@/lib/fleet/ops";
import {
	applyOccupancyUpdates,
	loadMachines,
	loadOccupancy,
} from "@/lib/fleet/registry";
import { getServiceSupabase } from "@/lib/supabase/service";
import { executeAgentTool, openAiToolsFor } from "./agent-exec";

export interface AgentScheduleRow {
	id: string;
	name: string;
	cron_expr: string;
	prompt: string;
	enabled: boolean;
	instance_id: string | null;
	tools: unknown;
	keep_warm_minutes: number | null;
	last_run_at: string | null;
	created_by: string | null;
}

const AGENT_MAX_ROUNDS = 4;

export type Qwen9AgentTurn =
	| { kind: "final"; text: string }
	| { kind: "tool"; name: string; args: Record<string, unknown> };

/** First JSON object in a 9B reply, or null. Strings and braces are respected. */
export function firstJsonObject(text: string): Record<string, unknown> | null {
	const start = text.indexOf("{");
	if (start < 0) return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				try {
					const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						return parsed as Record<string, unknown>;
					}
				} catch {
					// Not JSON (e.g. "{step}" in prose): look for a later object.
				}
				return firstJsonObject(text.slice(start + 1));
			}
		}
	}
	return null;
}

export function parseQwen9AgentTurn(text: string): Qwen9AgentTurn {
	const obj = firstJsonObject(text);
	const tool = typeof obj?.tool === "string" ? obj.tool.trim() : "";
	if (tool) {
		const args =
			obj?.args && typeof obj.args === "object" && !Array.isArray(obj.args)
				? (obj.args as Record<string, unknown>)
				: {};
		return { kind: "tool", name: tool, args };
	}
	if (typeof obj?.final === "string") return { kind: "final", text: obj.final };
	return { kind: "final", text: text.trim() };
}

function agentSystemPrompt(
	tools: ReturnType<typeof openAiToolsFor>,
): string {
	const lines = tools.map(
		(t) => `- ${t.function.name}: ${t.function.description.slice(0, 240)}`,
	);
	return [
		"You are an unattended fleet agent. Call only the provided tools. Be brief.",
		"Reply with one JSON object and no other text.",
		'Call a tool with {"tool":"name","args":{}}.',
		'Finish with {"final":"your answer"}.',
		"Tools:",
		...lines,
	].join("\n");
}

export function dueSchedules(
	rows: AgentScheduleRow[],
	now = new Date(),
): AgentScheduleRow[] {
	return rows.filter(
		(r) =>
			r.enabled &&
			r.prompt.trim() &&
			isScheduleDue({ cronExpr: r.cron_expr, lastRunAt: r.last_run_at, now }),
	);
}

export async function runDueFleetAgentSchedules(now = new Date()): Promise<{
	ok: true;
	due: number;
	ran: number;
	results: Array<{ id: string; status: string; error?: string }>;
}> {
	const supabase = getServiceSupabase();
	const { data: rows, error } = await supabase
		.from("fleet_agent_schedules")
		.select(
			"id, name, cron_expr, prompt, enabled, instance_id, tools, keep_warm_minutes, last_run_at, created_by",
		)
		.eq("enabled", true);
	if (error) throw new Error(error.message);
	const due = dueSchedules((rows ?? []) as AgentScheduleRow[], now);
	if (due.length === 0) {
		return { ok: true, due: 0, ran: 0, results: [] };
	}

	const results: Array<{ id: string; status: string; error?: string }> = [];
	for (const row of due) {
		const out = await runOneSchedule(row);
		results.push(out);
		await supabase
			.from("fleet_agent_schedules")
			.update({
				last_run_at: now.toISOString(),
				last_status: out.status,
				last_error: out.error ?? null,
			})
			.eq("id", row.id);
	}
	return {
		ok: true,
		due: due.length,
		ran: results.filter((r) => r.status === "ok").length,
		results,
	};
}

async function runOneSchedule(
	row: AgentScheduleRow,
): Promise<{ id: string; status: string; error?: string }> {
	const supabase = getServiceSupabase();
	const now = Date.now();
	const occupancy = await loadOccupancy(supabase, now);
	const machines = await loadMachines(supabase);
	const userId = row.created_by?.trim() || "fleet-agent";
	const pick = (up: typeof machines) => pickQwen9ChromeBox({ machines: up, occupancy, now, userId });
	const box = pick(await machinesStillThere(supabase, machines, pick));
	if (!box) {
		return {
			id: row.id,
			status: "error",
			error: "Qwen 3.5 9B Chrome is not ready",
		};
	}
	const allow = filterAgentTools(row.tools);
	const tools = openAiToolsFor(allow);
	const systemPrompt = agentSystemPrompt(tools);
	let prompt = row.prompt;
	const toolInstanceId = row.instance_id?.trim() || null;
	try {
		await applyOccupancyUpdates(
			[
				{
					op: "occupy",
					userId,
					instanceId: box.instanceId,
					jobsServedThisTurn: 1,
					jobClass: "chrome_interactive",
				},
			],
			now,
			supabase,
		);
		for (let round = 0; round < AGENT_MAX_ROUNDS; round++) {
			const out = await completeChromeQwen9(box.instanceId, {
				prompt,
				systemPrompt,
				userId,
				maxTokens: 1024,
				temperature: 0.2,
				timeoutMs: round === 0 ? 110_000 : 45_000,
			});
			const turn = parseQwen9AgentTurn(out.text);
			if (turn.kind === "final") {
				if (!turn.text.trim()) {
					throw new FleetOpError("Qwen 3.5 9B returned empty", 502);
				}
				return { id: row.id, status: "ok" };
			}
			const result = await executeAgentTool({
				name: turn.name,
				args: turn.args,
				allowlist: allow,
				userId,
				instanceId: toolInstanceId,
			});
			prompt += `\n\nTool ${turn.name} result:\n${JSON.stringify(result).slice(0, 8000)}`;
		}
		throw new FleetOpError("Qwen 3.5 9B agent hit the round cap", 502);
	} catch (e) {
		return {
			id: row.id,
			status: "error",
			error: e instanceof Error ? e.message : String(e),
		};
	} finally {
		await applyOccupancyUpdates(
			[{ op: "release", userId, jobClass: "chrome_interactive" }],
			Date.now(),
			supabase,
		).catch(() => {});
	}
}
