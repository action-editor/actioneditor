import type { AppRequest } from "@/src/web/http";
import { hasWorkflowMachineArg } from "@/lib/fleet/workflow-stamp";
import { completeForUser, ownKeyFailure, parseOwnKeyCompleteBody } from "@/lib/llm/own-keys";
import { jobPassAnswers, verifyOwnKeyJobPass, workflowJobForUse, workflowKeyAnswersOn } from "@/lib/llm/own-keys/job-pass";
import { hasWorkflowKeyArg, workflowKeyRef } from "@/lib/llm/own-keys/job-tools";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/llm/own-key/job-complete
 *   Authorization: Bearer <job pass>
 *   { prompt, systemPrompt?, maxTokens?, temperature?, schema? } → { text }
 *
 * One answer for a queued job that a machine is running, through the job
 * owner's own AI key. The machine never holds the key: it shows the job's pass
 * (lib/llm/own-keys/job-pass.ts), and the server opens the key for this one
 * provider call. The account comes from the job row, the kind of work from the
 * row's tool; a `use` in the body is ignored. A job a HighLevel workflow queued
 * on an agency's or a location's key (the row's signed `__workflowKey`) is
 * answered through that key, recorded against its scope. This site's own key,
 * for a paid run, answers only its own machines. Failures are the same
 * { error, code } as /api/llm/own-key/complete, plus 401 for a missing or
 * expired pass and 403/409 when the job no longer matches it.
 */

// One provider call may take 120 s (OWN_KEY_TIMEOUT_MS), and a refused part of a request is sent again.
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: AppRequest) {
	const auth = request.headers.get("authorization") ?? "";
	const claims = verifyOwnKeyJobPass(auth.startsWith("Bearer ") ? auth.slice(7).trim() : null);
	if (!claims) {
		return Response.json({ error: "This job pass is missing or has expired.", code: "invalid" }, { status: 401, headers: NO_STORE });
	}
	const db = getServiceSupabase();
	const { data: row } = await db
		.from("mcp_jobs")
		.select("id, user_id, tool, status, instance_id, args")
		.eq("id", claims.jobId)
		.maybeSingle();
	const check = jobPassAnswers(claims, row as never);
	if (!check.ok) {
		return Response.json({ error: check.error, code: "invalid" }, { status: check.status, headers: NO_STORE });
	}
	try {
		const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
		const { request: question } = parseOwnKeyCompleteBody(raw ? { ...raw, use: check.use } : null);
		const args = (row as { args?: Record<string, unknown> | null } | null)?.args ?? null;
		let answer: { text: string };
		if (hasWorkflowKeyArg(args)) {
			const ref = workflowKeyRef(args, check.userId);
			if (!ref) {
				return Response.json(
					{ error: "This HighLevel workflow step's AI key could not be confirmed. Run the step again.", code: "invalid" },
					{ status: 403, headers: NO_STORE },
				);
			}
			if (!workflowKeyAnswersOn(ref, claims.instanceId)) {
				return Response.json(
					{ error: "This HighLevel workflow step's AI answers only the machine the step runs on.", code: "invalid" },
					{ status: 403, headers: NO_STORE },
				);
			}
			const { completeWithWorkflowKey } = await import("@/integrations/highlevel-workflows");
			answer = await completeWithWorkflowKey(db, ref, question, request.signal, { job: workflowJobForUse(check.use), jobId: claims.jobId });
		} else if (hasWorkflowMachineArg(args)) {
			// Its machine's own model writes it: the key of the person whose account the job is in never answers a workflow.
			return Response.json(
				{ error: "This HighLevel workflow step is written by the machine it runs on, with no AI key.", code: "invalid" },
				{ status: 403, headers: NO_STORE },
			);
		} else {
			answer = await completeForUser(db, check.userId, check.use, question, request.signal);
		}
		return Response.json({ text: answer.text }, { headers: NO_STORE });
	} catch (err) {
		if (request.signal.aborted) return new Response(null, { status: 499 });
		const failure = ownKeyFailure(err);
		if (failure.status === 500) console.error("[own-key] job answer failed:", err instanceof Error ? err.message : "unknown error");
		return Response.json({ error: failure.error, code: failure.code }, { status: failure.status, headers: NO_STORE });
	}
}
