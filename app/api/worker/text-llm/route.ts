import type { AppRequest } from "@/src/web/http";
import { DIRECTOR_ASK_TOOL, isPageLanguageTool, QWEN38_TEXT_TOOLS } from "@/lib/fleet/features";
import { stepQwen38TextJob, type Qwen38Completion } from "@/lib/fleet/qwen38-text-job";
import { isAnswerKey, loadJobAnswers, saveJobAnswer, seedAnswersFromEarlierTries } from "@/lib/fleet/text-llm-answers";
import { priorVisionWaits } from "@/lib/fleet/vision-wait";
import { languageStepProgress } from "@/lib/mcp/job-progress";
import { authenticateWorker } from "@/lib/fleet/worker-auth";
import { workerJobAccess } from "@/lib/fleet/worker-job-access";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/worker/text-llm?instanceId=
 *
 * One prompt step for a director question (clip ideas and social copy run
 * whole in a browser page since stage 4d and are refused here). The language box calls
 * llama-server itself and posts the answer back. Look ideas are not served.
 * The answers live on the server (mcp_job_llm_answers): the box posts only
 * the newest one, and they outlast a scene-timeline wait or a yield.
 *
 * `jobId` is required: the user, tool and args are the job row's, never the
 * body's, and the row must be pending or running, held by the caller (or by
 * nobody yet), and a job the caller's machine may serve (worker-job-access.ts).
 * So a worker token cannot read another user's transcript into a prompt or
 * write clip ideas into their pipeline by naming them.
 */
export async function POST(req: AppRequest) {
	const supabase = getServiceSupabase();
	const who = await authenticateWorker(req, supabase);
	if (!who) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	let body: {
		tool?: unknown;
		args?: unknown;
		userId?: unknown;
		completions?: unknown;
		visionJobId?: unknown;
		/** The mcp_jobs row: its answers are kept server-side (text-llm-answers.ts). */
		jobId?: unknown;
		/** The answer to the last step's prompt, under the promptKey it came with. */
		answer?: unknown;
	};
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const jobId = typeof body.jobId === "string" && body.jobId ? body.jobId : null;
	if (!jobId) {
		return Response.json({ error: "jobId is required" }, { status: 400 });
	}
	// The worker patches its job to running before the first step. With no
	// live row left, the job was cancelled, so the language box stops here.
	const { data: row } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, status, instance_id")
		.eq("id", jobId)
		.in("status", ["pending", "running"])
		.maybeSingle();
	const bodyTool = typeof body.tool === "string" ? body.tool : "";
	if (!row || (bodyTool && bodyTool !== row.tool)) {
		return Response.json({ error: "This job was cancelled or already finished." }, { status: 409 });
	}
	const access = workerJobAccess(who, row);
	if (access === "refused") {
		return Response.json({ error: "This machine may not run that job." }, { status: 403 });
	}
	const heldBy = typeof row.instance_id === "string" ? row.instance_id.trim() : "";
	if (access === "held-elsewhere" || (heldBy && who.instanceId && heldBy !== who.instanceId)) {
		return Response.json({ error: "Another machine holds this job." }, { status: 409 });
	}
	const tool = String(row.tool ?? "");
	const userId = String(row.user_id ?? "");
	if (!tool || !userId) {
		return Response.json({ error: "This job was cancelled or already finished." }, { status: 409 });
	}
	// Clip ideas and social copy run whole in a browser page:
	// no box steps them here. The box's
	// controller hands them to the person's page (page-language-job.mjs).
	if (isPageLanguageTool(tool)) {
		return Response.json(
			{ error: "Clip ideas and social copy run in a browser page now, not step by step here.", pageRun: true },
			{ status: 410 },
		);
	}
	const args =
		row.args && typeof row.args === "object" && !Array.isArray(row.args)
			? (row.args as Record<string, unknown>)
			: {};
	const completions = Array.isArray(body.completions)
		? (body.completions as Qwen38Completion[])
		: [];
	try {
		const posted = body.answer as { key?: unknown; text?: unknown } | null | undefined;
		if (posted && isAnswerKey(posted.key) && typeof posted.text === "string") {
			await saveJobAnswer(supabase, jobId, posted.key, posted.text);
		}
		let answers = await loadJobAnswers(supabase, jobId);
		// A retry's first step: take over what its earlier tries answered.
		if (answers.size === 0) {
			try {
				const copied = await seedAnswersFromEarlierTries(supabase, { jobId, userId, tool });
				if (copied > 0) {
					console.log(`[text-llm] ${jobId} resumes with ${copied} answers from earlier tries`);
					answers = await loadJobAnswers(supabase, jobId);
				}
			} catch (e) {
				console.warn("[text-llm] earlier-try answers", jobId, e instanceof Error ? e.message : e);
			}
		}
		// The box reports no progress of its own: say how far the answers are.
		const { error: progressError } = await supabase
			.from("mcp_jobs")
			.update({ progress: languageStepProgress(answers.size, priorVisionWaits(args) >= 1, tool) })
			.eq("id", jobId)
			.eq("status", "running");
		if (progressError) console.warn("[text-llm] progress", jobId, progressError.message);
		const step = await stepQwen38TextJob({
			tool,
			args,
			userId,
			completions,
			answers,
			visionJobId:
				typeof body.visionJobId === "string" ? body.visionJobId : null,
		});
		if (step.done || !("prompt" in step)) return Response.json(step);
		// A chat question yields only to another chat question. Background clip
		// ideas and social copy yield to any waiting chat question, including this
		// user's, and to another user's text job.
		const { data: waiting } = await supabase
			.from("mcp_jobs")
			.select("user_id, tool")
			.eq("status", "pending")
			.in(
				"tool",
				tool === DIRECTOR_ASK_TOOL ? [DIRECTOR_ASK_TOOL] : [...QWEN38_TEXT_TOOLS],
			)
			.limit(50);
		const othersWaiting = (waiting ?? []).some(
			(row) =>
				row.user_id !== userId ||
				(tool !== DIRECTOR_ASK_TOOL && row.tool === DIRECTOR_ASK_TOOL),
		);
		return Response.json({ ...step, othersWaiting });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return Response.json({ error: message }, { status: 500 });
	}
}
