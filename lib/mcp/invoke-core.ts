/**
 * The work of POST /api/mcp/invoke (the in-app AI chat's cookie-authenticated
 * call into the tool registry), apart from reading the cookie, so it is tested
 * as it is. It applies what /api/mcp applies to an API key: the argument
 * repair pass, and the upgrade question in place of a
 * bare error when the account's plan or free credits are what stopped it.
 *
 * A call with `scheduledFor` is checked the same way and kept to run later
 * (lib/mcp/scheduled-calls.ts); the sweep that makes it then comes back here
 * with `handoff`, so a browser tool returns once a tab or box claims it.
 */

import { withStoreAccount } from "@/lib/source/store/account";
import { withAgentTrial } from "@/lib/job/requirements";
import { upgradeAskFromBody, upgradeAskFromError, upgradeReply, type UpgradeAsk } from "@/lib/mcp/account-asks";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { getTool } from "@/lib/mcp/registry";
import { parseScheduledFor, ScheduleCallError, SCHEDULABLE_TOOLS, scheduleToolCall, takeScheduledFor } from "@/lib/mcp/scheduled-calls";
import { scheduledRunOnFor, takeRunOn, withRunOnPick } from "@/lib/mcp/run-on-arg";
import { siteGpuOfferNow } from "@/lib/site/settings";
import { RUN_ON_ARG, RunOnError, withRunOn } from "@/lib/mcp/scheduled-run-on";
import { McpToolError } from "@/lib/mcp/types";
import { validateToolArgs } from "@/lib/mcp/validate-args";
import { getServiceSupabase } from "@/lib/supabase/service";
import { trialNoticeForTool } from "@/lib/plan/trial-credits";

export interface InvokeOutcome {
	status: number;
	body: Record<string, unknown>;
}

/** A 402 the chat's runner and upgrade listener read (`upgrade.feature`), with the askUser reply in it. */
async function upgradeOutcome(userId: string, tool: string, ask: UpgradeAsk, args: Record<string, unknown>): Promise<InvokeOutcome> {
	const notice = await trialNoticeForTool(userId, tool, args).catch(() => null);
	const reply = upgradeReply(
		tool,
		notice
			? { ...ask, trial: { ...(ask.trial ?? {}), bucket: ask.trial?.bucket ?? notice.bucket, remaining: notice.trialRemaining, limit: notice.trialLimit } }
			: ask,
	);
	return { status: 402, body: reply };
}

export async function invokeToolForUser(
	userId: string,
	body: { tool?: string; args?: Record<string, unknown> },
	opts: { handoff?: boolean; claimTimeoutMs?: number } = {},
): Promise<InvokeOutcome> {
	const tool = getTool(body.tool ?? "");
	if (!tool) return { status: 404, body: { error: `Unknown tool: ${body.tool}` } };
	const rawArgs = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};

	// The editor's own `__`-prefixed fields are not the model's: they pass as they are,
	// never renamed to a near-miss declared key.
	const internal = Object.fromEntries(Object.entries(rawArgs).filter(([k]) => k.startsWith("__")));
	const { scheduledFor, rest: afterSchedule } = takeScheduledFor(
		Object.fromEntries(Object.entries(rawArgs).filter(([k]) => !k.startsWith("__"))),
		tool.inputSchema,
	);
	// `runOn`: where this one call runs (lib/mcp/run-on-arg.ts), applied once the arguments pass.
	const { runOn, rest: declared } = takeRunOn(afterSchedule, tool.inputSchema);
	let runAt: Date | null = null;
	if (scheduledFor !== undefined && scheduledFor !== null && scheduledFor !== "") {
		if (!SCHEDULABLE_TOOLS.has(tool.name)) {
			return { status: 400, body: { error: `${tool.name} cannot be scheduled; call it without scheduledFor.` } };
		}
		try {
			runAt = parseScheduledFor(scheduledFor);
		} catch (e) {
			return { status: 400, body: { error: e instanceof Error ? e.message : "Bad scheduledFor" } };
		}
	}
	const checked = validateToolArgs(tool, declared);
	if (!checked.ok) {
		return {
			status: 400,
			body: {
				error: `Invalid arguments for ${tool.name}: ${checked.problems.join("; ")}.`,
				missing: checked.missing,
				retry: checked.retry,
				corrections: checked.corrections,
			},
		};
	}
	let args = { ...checked.args, ...internal };
	if (!runAt && runOn !== undefined) {
		try {
			args = withRunOnPick(tool.name, args, runOn, { siteGpu: siteGpuOfferNow() !== "nobody" });
		} catch (e) {
			return { status: 400, body: { error: e instanceof Error ? e.message : "Bad runOn" } };
		}
	}
	if (runAt) {
		try {
			// `__runOn` is where this one call runs (lib/mcp/scheduled-run-on.ts):
			// kept only when it is a place this tool can run. A public `runOn` wins.
			const pick = runOn !== undefined ? scheduledRunOnFor(tool.name, args, runOn, { siteGpu: siteGpuOfferNow() !== "nobody" }) : internal[RUN_ON_ARG];
			const kept = withRunOn(tool.name, args, pick);
			const result = await scheduleToolCall(getServiceSupabase(), { userId, tool: tool.name, args: kept, at: runAt });
			return { status: 200, body: { result } };
		} catch (e) {
			const status = e instanceof ScheduleCallError ? e.status : e instanceof RunOnError ? 400 : 500;
			return { status, body: { error: e instanceof Error ? e.message : "Could not schedule" } };
		}
	}
	try {
		const result =
			tool.runtime === "browser"
				? await dispatchBrowserJob({
						userId,
						tool: tool.name,
						args: withAgentTrial(tool.name, args),
						handoff: opts.handoff === true || tool.longRunning === true,
						claimTimeoutMs: opts.claimTimeoutMs,
					})
				: tool.handler
					? // The tool works in this person's own search store namespaces.
						await withStoreAccount(userId, async () =>
							tool.handler?.(args, {
								userId,
								supabase: getServiceSupabase(),
							}),
						)
					: null;
		if (result == null && tool.runtime !== "browser") {
			return { status: 500, body: { error: `Tool ${tool.name} has no handler` } };
		}
		const failed = result && typeof result === "object" && (result as { ok?: unknown }).ok === false;
		const askInBody = failed ? upgradeAskFromBody(result) : null;
		if (askInBody) return upgradeOutcome(userId, tool.name, askInBody, args);
		const trial = await trialNoticeForTool(userId, tool.name, args);
		return {
			status: 200,
			body: {
				result,
				...(trial
					? { trialRemaining: trial.trialRemaining, trialLimit: trial.trialLimit, upgradeUrl: trial.upgradeUrl }
					: {}),
			},
		};
	} catch (err) {
		const ask = upgradeAskFromError(err);
		if (ask) return upgradeOutcome(userId, tool.name, ask, args);
		const status = err instanceof McpToolError ? err.status : 500;
		const message = err instanceof Error ? err.message : "Tool failed";
		return { status, body: { error: message } };
	}
}
