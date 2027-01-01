import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { CLOUD_PROMPT_CHARS, CLOUD_SCHEMA_CHARS } from "@/lib/ai-director/cloud-question";
import { machinesStillThere, offerJob } from "@/lib/fleet/job-offer";
import { chooseDirectorQuestionBox, directorAskTarget, qwen9bQuestionBox } from "@/lib/fleet/scheduler";
import { loadMachinesFor, loadOccupancy } from "@/lib/fleet/registry";
import { getServiceSupabase } from "@/lib/supabase/service";
import { featureAllowed } from "@/lib/plan/entitlements-read";
import { directorTrialCharges, directorTrialOf, type TrialBucket } from "@/lib/job/requirements";
import {
	cloudCreditsUsable,
	consumeTrialCharges,
	DIRECTOR_ASKS_PER_TURN,
	directorTurnAsks,
	trialAvailable,
	trialLimit,
	trialResetsAt,
} from "@/lib/plan/trial-credits";
import { formatTrialNote, TRIAL_NOTE_HEADER, type TrialNote } from "@/lib/plan/upgrade-offers";

/**
 * One Built In AI question.
 *
 * POST enqueues `director_ask` on the always-on box that is free: Qwen 3.8
 * 27B, or the Qwen 3.5 9B editor when someone else already has the 27B box.
 * That box is called, and picks the question up on its pending poll. GET waits for the
 * answer. `{ fallback: "qwen9b" }` means neither box is up, or the plan does
 * not cover the cloud director, and the tab should load Qwen 3.5 9B itself.
 */

type DirectorTrial =
	| { granted: true; note: TrialNote | null }
	| { granted: false; bucket: TrialBucket | null };

/**
 * Spend this turn's director credits, if the account has them. Free for repeat
 * asks in a turn. On the turn's first ask, `note` says what is left.
 */
async function directorTrialGranted(
	userId: string,
	turn: { threadId: string; turn: number } | null,
	first: boolean,
	jobId: string,
): Promise<DirectorTrial> {
	if (!turn) return { granted: false, bucket: null };
	try {
		if (!(await cloudCreditsUsable(userId))) return { granted: false, bucket: null };
		// The turn is the browser's to name: cap the questions one credit buys.
		if ((await directorTurnAsks(userId, turn)) >= DIRECTOR_ASKS_PER_TURN) {
			return { granted: false, bucket: null };
		}
		// The credit names the question's job (made just after, with this id), so a
		// question that fails gives it back, as every other cloud task does.
		const out = await consumeTrialCharges(userId, directorTrialCharges(turn.threadId, turn.turn), { jobId });
		if (!out.granted) return { granted: false, bucket: out.bucket };
		if (!first || !out.last) return { granted: true, note: null };
		const [limit, resetsAt] = await Promise.all([trialLimit(out.last.bucket), trialResetsAt(userId)]);
		return {
			granted: true,
			note:
				limit > 0
					? { bucket: out.last.bucket, remaining: out.last.remaining, limit, ...(resetsAt ? { resetsAt } : {}) }
					: null,
		};
	} catch (err) {
		console.warn("[ai-director/ask] trial read failed", userId, err);
		return { granted: false, bucket: null };
	}
}

async function userId(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function clampTokens(value: unknown): number {
	const n = typeof value === "number" ? value : 480;
	if (!Number.isFinite(n)) return 480;
	return Math.max(32, Math.min(2000, Math.round(n)));
}

function clampTemp(value: unknown): number {
	const n = typeof value === "number" ? value : 0.4;
	if (!Number.isFinite(n)) return 0.4;
	return Math.max(0, Math.min(1, n));
}

export async function POST(request: AppRequest) {
	const id = await userId();
	if (!id) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: {
		prompt?: unknown;
		systemPrompt?: unknown;
		maxTokens?: unknown;
		temperature?: unknown;
		thinking?: unknown;
		/** JSON Schema llama-server enforces on the answer. */
		schema?: unknown;
		/** The director video and turn this question is part of, when the user sent one. */
		trial?: { threadId?: unknown; turn?: unknown; first?: unknown };
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
	if (!prompt) return Response.json({ error: "prompt is required" }, { status: 400 });
	if (prompt.length > CLOUD_PROMPT_CHARS) {
		return Response.json({ error: "prompt is too long" }, { status: 400 });
	}
	const systemPrompt =
		typeof body.systemPrompt === "string" ? body.systemPrompt.slice(0, 12_000) : "";
	const schema =
		body.schema && typeof body.schema === "object" && !Array.isArray(body.schema)
			? (body.schema as Record<string, unknown>)
			: null;
	if (schema && JSON.stringify(schema).length > CLOUD_SCHEMA_CHARS) {
		return Response.json({ error: "schema is too long" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	const now = Date.now();
	let machines = await loadMachinesFor(supabase, id);
	if (directorAskTarget(machines, now) === "none") return Response.json({ fallback: "qwen9b" });
	const covered = await featureAllowed(id, "cloud_compute", "ai-director/ask");
	// The question is given to it by name, so for somebody it would answer, one that only rests is made sure of.
	if (covered || (await cloudCreditsUsable(id).catch(() => false))) {
		machines = await machinesStillThere(supabase, machines, (up) => qwen9bQuestionBox(up, now));
	}
	const target = directorAskTarget(machines, now);
	if (target === "none") return Response.json({ fallback: "qwen9b" });
	// The cloud director is paid; the tab's own Qwen 3.5 9B is free. A Free
	// account can spend trial credits: one per video, one per revision after
	// that, shared by every question inside a turn. No 402 when they run out:
	// the director asks several times a turn, so it answers locally instead.
	// Checked once a box is up, so a local answer never spends a credit.
	const directorTrial = directorTrialOf({ __directorTrial: body.trial });
	const jobId = crypto.randomUUID();
	let trialNote: TrialNote | null = null;
	let tookCredit = false;
	if (!covered) {
		const trial = await directorTrialGranted(id, directorTrial, body.trial?.first === true, jobId);
		if (!trial.granted) {
			return Response.json({
				fallback: "qwen9b",
				upgrade: {
					feature: "cloud_compute",
					...(trial.bucket ? { trial: { bucket: trial.bucket, remaining: 0 } } : {}),
				},
			});
		}
		trialNote = trial.note;
		tookCredit = true;
	}
	const { data: queued } = await supabase
		.from("mcp_jobs")
		.select("user_id, args")
		.eq("tool", "director_ask")
		.in("status", ["pending", "running"])
		.neq("user_id", id)
		.limit(20);
	const others = (queued ?? []).map((row) => {
		const args =
			row.args && typeof row.args === "object" && !Array.isArray(row.args)
				? (row.args as Record<string, unknown>)
				: {};
		const instanceId = args.__instanceId;
		return {
			instanceId: typeof instanceId === "string" && instanceId.trim() ? instanceId : null,
		};
	});
	const instanceId = chooseDirectorQuestionBox(
		machines,
		await loadOccupancy(supabase, now),
		now,
		others,
	);
	const args = {
		prompt,
		systemPrompt: systemPrompt || null,
		maxTokens: clampTokens(body.maxTokens),
		temperature: clampTemp(body.temperature),
		thinking: body.thinking === true,
		...(schema ? { schema } : {}),
		__workerOnly: true,
		// The fleet gate checks this against the credits taken above.
		...(directorTrial ? { __directorTrial: directorTrial } : {}),
		...(instanceId ? { __instanceId: instanceId } : {}),
	};
	const { data, error } = await supabase
		.from("mcp_jobs")
		.insert({ id: jobId, user_id: id, tool: "director_ask", args, status: "pending" })
		.select("id")
		.single();
	if (error || !data) {
		// A credit taken above names this job: record it as failed so the credit comes back.
		if (tookCredit) {
			await supabase
				.from("mcp_jobs")
				.insert({ id: jobId, user_id: id, tool: "director_ask", args: {}, status: "error", error: "Could not queue the question" })
				.then(
					() => undefined,
					() => undefined,
				);
		}
		return Response.json({ error: error?.message ?? "Could not queue the question" }, { status: 500 });
	}
	offerJob({ id: jobId, tool: "director_ask", userId: id, args });
	return Response.json(
		{ jobId: data.id as string, engine: target },
		trialNote ? { headers: { [TRIAL_NOTE_HEADER]: formatTrialNote(trialNote) } } : undefined,
	);
}

export async function GET(request: AppRequest) {
	const id = await userId();
	if (!id) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (request.nextUrl.searchParams.get("engine") === "1") {
		if (
			!(await featureAllowed(id, "cloud_compute", "ai-director/engine")) &&
			!(await trialAvailable(id, "director_video").catch(() => false))
		) {
			return Response.json({ engine: "qwen9b" });
		}
		const supabase = getServiceSupabase();
		return Response.json({ engine: "qwen9b" });
	}
	const jobId = request.nextUrl.searchParams.get("jobId")?.trim() ?? "";
	if (!jobId) return Response.json({ error: "jobId is required" }, { status: 400 });
	const supabase = getServiceSupabase();
	const { data: row } = await supabase
		.from("mcp_jobs")
		.select("status, result, error, user_id, tool")
		.eq("id", jobId)
		.maybeSingle();
	if (!row || row.user_id !== id || row.tool !== "director_ask") {
		return Response.json({ error: "Question not found" }, { status: 404 });
	}
	if (row.status === "done") {
		const result = row.result as { text?: unknown } | null;
		const text = typeof result?.text === "string" ? result.text : "";
		return Response.json({ status: "done", text });
	}
	if (row.status === "error") {
		return Response.json({
			status: "error",
			error: typeof row.error === "string" ? row.error : "Built In AI failed",
		});
	}
	return Response.json({ status: row.status === "running" ? "running" : "pending" });
}
