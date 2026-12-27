import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { featureAllowed, UpgradeRequiredError } from "@/lib/plan/entitlements-read";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { fleetFeatureForJob, trialCreditsForJob } from "@/lib/job/requirements";
import { requestIp, trialAdmission } from "@/lib/plan/trial-credits";
import { BACKGROUND_REQUEST_HEADER, formatTrialNote, TRIAL_NOTE_HEADER } from "@/lib/plan/upgrade-offers";
import { isSaladTranscribeTool } from "@/lib/fleet/transcribe-replica";
import { getServiceSupabase } from "@/lib/supabase/service";
import { transcribeStatusMessage } from "@/lib/transcript/status";
import { assertFileJob } from "@/lib/mcp/file-job-reach";
import { syncDomainOnJobEnd } from "@/lib/mcp/job-domain-sync";
import { McpToolError } from "@/lib/mcp/types";

const LOCAL_DROP_ERROR = "Stopped in the local browser";

/**
 * A transcription running in the open tab. While the tab heartbeats, the job
 * stays here. If the window closes, release puts it back on the queue so the
 * cloud machine continues from the chunks already saved.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: {
		action?: string;
		jobId?: string;
		tool?: string;
		args?: Record<string, unknown>;
		chunksDone?: number;
		chunksTotal?: number;
		/** Release after the local run failed, rather than because the tab closed. */
		afterFailure?: boolean;
		/** The tab can ask the user: offer a free credit instead of refusing. */
		offerTrial?: boolean;
		/** The user agreed to spend a free credit on this file. */
		useTrial?: boolean;
	};
	try {
		body = JSON.parse(await request.text()) as typeof body;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const action = body.action ?? "start";

	if (action === "start") {
		const tool = String(body.tool ?? "");
		const args = body.args ?? {};
		if (!isSaladTranscribeTool(tool)) {
			return Response.json({ error: "unsupported tool" }, { status: 400 });
		}
		if (!String(args.url ?? "").trim()) {
			return Response.json({ error: "url is required" }, { status: 400 });
		}
		// A file on this computer is read only by the tab that holds it: no job
		// row names it, and no cloud machine or other tab is handed it.
		if (args.provider === "Local" || /^blob:/i.test(String(args.url))) {
			return Response.json({ error: "A file on this computer is transcribed only on this computer." }, { status: 400 });
		}
		try {
			await assertFileJob(supabase, userId, tool, args);
		} catch (err) {
			if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
			throw err;
		}
		const { data, error } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: userId,
				tool,
				args,
				status: "running",
				attempts: 0,
				progress: {
					phase: "transcribing",
					message: transcribeStatusMessage("Local Browser", 0, 0),
					progress: 5,
				},
			})
			.select("id")
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({ jobId: data?.id ?? null });
	}

	const jobId = String(body.jobId ?? "");
	if (!jobId) return Response.json({ error: "jobId required" }, { status: 400 });

	if (action === "release") {
		const { data: row } = await supabase
			.from("mcp_jobs")
			.select("tool, args")
			.eq("id", jobId)
			.eq("user_id", userId)
			.eq("status", "running")
			.maybeSingle();
		if (!row) return Response.json({ ok: true, skipped: true });
		const args = (row.args ?? {}) as Record<string, unknown>;
		// Transcribing in your own tab is free on every plan; finishing it in the
		// cloud is not. Without the plan for it, the job waits for the user's next
		// open tab instead of a cloud box that would refuse it.
		const cloud = await featureAllowed(
			userId,
			fleetFeatureForJob(String(row.tool ?? ""), args),
			"transcribe-handoff/release",
			{ pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null },
		);
		const tool = String(row.tool ?? "");
		const trialAsked = body.afterFailure === true && (body.offerTrial === true || body.useTrial === true);
		// A Free account's credits: only for a file the user picked, after asking.
		if (
			!cloud &&
			trialAsked &&
			request.headers.get(BACKGROUND_REQUEST_HEADER) !== "1" &&
			trialCreditsForJob(tool, { ...args, __trial: true }, jobId)
		) {
			const credits = await trialAdmission(userId, "cloud_transcribe", {
				ip: body.useTrial === true ? requestIp(request) : null,
			}).catch(() => null);
			if (credits && body.useTrial !== true) {
				return Response.json({ ok: false, trialOffer: credits });
			}
			if (credits) {
				const { error } = await supabase
					.from("mcp_jobs")
					.update({
						status: "pending",
						args: { ...args, __workerOnly: true, __trial: true },
						updated_at: new Date().toISOString(),
					})
					.eq("id", jobId)
					.eq("user_id", userId)
					.eq("status", "running");
				if (error) return Response.json({ error: error.message }, { status: 500 });
				return Response.json(
					{ ok: true },
					{
						headers: {
							[TRIAL_NOTE_HEADER]: formatTrialNote({
								bucket: "cloud_transcribe",
								remaining: Math.max(credits.remaining - 1, 0),
								limit: credits.limit,
								...(credits.resetsAt ? { resetsAt: credits.resetsAt } : {}),
							}),
						},
					},
				);
			}
		}
		if (!cloud && body.afterFailure === true) {
			// The tab already failed at this file, so waiting for it would loop.
			await supabase
				.from("mcp_jobs")
				.update({
					status: "error",
					error: "Local transcription failed; finishing it in the cloud needs a paid plan",
					updated_at: new Date().toISOString(),
				})
				.eq("id", jobId)
				.eq("user_id", userId)
				.eq("status", "running");
			return new UpgradeRequiredError(fleetFeatureForJob(String(row.tool ?? ""), args)).toResponse();
		}
		const { __workerOnly: _workerOnly, ...tabArgs } = args;
		const { error } = await supabase
			.from("mcp_jobs")
			.update({
				status: "pending",
				args: cloud ? { ...args, __workerOnly: true } : tabArgs,
				updated_at: new Date().toISOString(),
			})
			.eq("id", jobId)
			.eq("user_id", userId)
			.eq("status", "running");
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({ ok: true });
	}

	if (action === "drop") {
		const { data: dropped, error } = await supabase
			.from("mcp_jobs")
			.update({
				status: "error",
				error: LOCAL_DROP_ERROR,
				updated_at: new Date().toISOString(),
			})
			.eq("id", jobId)
			.eq("user_id", userId)
			.eq("status", "running")
			.select("id, tool, args")
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		if (dropped) {
			// The tab stopped on purpose (pause, hidden, cancel). Its row
			// goes failed with the words so far kept; Transcribe starts it again.
			await syncDomainOnJobEnd(
				supabase,
				{
					id: String(dropped.id),
					tool: String(dropped.tool ?? ""),
					user_id: userId,
					args: (dropped.args ?? null) as Record<string, unknown> | null,
				},
				{ status: "error", error: LOCAL_DROP_ERROR },
			);
		}
		return Response.json({ ok: true });
	}

	if (action === "finish") {
		const { error } = await supabase
			.from("mcp_jobs")
			.update({
				status: "done",
				updated_at: new Date().toISOString(),
			})
			.eq("id", jobId)
			.eq("user_id", userId)
			.eq("status", "running");
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({ ok: true });
	}

	const done = typeof body.chunksDone === "number" ? body.chunksDone : 0;
	const total = typeof body.chunksTotal === "number" ? body.chunksTotal : 0;
	const { error } = await supabase
		.from("mcp_jobs")
		.update({
			progress: {
				phase: "transcribing",
				message: transcribeStatusMessage("Local Browser", done, total),
				progress: total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 5,
				...(total > 0 ? { chunksDone: done, chunksTotal: total } : {}),
			},
			updated_at: new Date().toISOString(),
		})
		.eq("id", jobId)
		.eq("user_id", userId)
		.eq("status", "running");
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
