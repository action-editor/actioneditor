import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { readJobFollowingRetries } from "@/lib/mcp/retry-chain";
import { getServiceSupabase } from "@/lib/supabase/service";
import { dispatchBrowserJob, type RunningJobHandle } from "@/lib/mcp/relay";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { assertFileJob } from "@/lib/mcp/file-job-reach";
import { McpToolError } from "@/lib/mcp/types";
import { indexFirstUrl } from "@/lib/media/indexed-url";
import { parseManifest } from "@/lib/bulk-generate/source-parts";
import { featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";
import {
	authorizeHostCloud,
	isOwnHostTranscript,
	readHostJobFollowingRetries,
	readHostTranscript,
	type HostCloudGrant,
	HOST_TRANSCRIBE_PROVIDER,
	hostCloudResponse,
	hostSessionForRead,
	hostSourceUrl,
	hostTranscriptFileId,
} from "@/integrations/hosts";
import type { HostSession } from "@/integrations/hosts";

/**
 * Source transcription cloud offload (first-party).
 *
 * Transcription runs an in-browser Whisper model, which can't reliably load on
 * memory-constrained clients (notably iOS webviews — the ~40MB
 * estimate balloons to ~250MB and the process is jettisoned). This route lets
 * such clients offload transcription to the always-on SaladCloud worker via the
 * existing `source_transcribe` browser-relay tool, then poll for completion.
 *
 * The worker persists the transcript to external_media_transcripts, so once the
 * job is done the client just refetches /api/external-transcripts.
 *
 * POST /api/source-transcribe/offload
 *   Body: { provider, fileId, url, mediaType, name?, pipelineId? }
 *   (an `experienceId` older clients send is ignored)
 *   → { available: false }                         (offload not configured)
 *   → { available: true, status: "done", result }   (ran inline, already persisted)
 *   → { available: true, status: "running", jobId }  (poll GET below)
 *
 * GET /api/source-transcribe/offload?jobId=...
 *   → { status, progress?, result?, error? }
 *
 * With the host session header (integrations/hosts/cloud-gate.ts), and
 * only then: POST takes { fileId (the site's id for the file), url,
 * mediaType, name? }. The url must be a short-lived address on the site
 * itself (hostSourceUrl); the transcript is filed under provider
 * "Host" and a file id scoped to the connection and host user, never as
 * one of the account's files; pipelineId is ignored. One
 * credit from the role's monthly allowance (tier "site"). GET answers only
 * for a job this session started, and adds `transcript` { text, words,
 * language, durationSec } once it is done, since the session cannot read
 * /api/external-transcripts.
 */

/** Credits one cloud transcription takes from a host role's monthly allowance. */
const WORDPRESS_TRANSCRIBE_CREDITS = 1;

export const maxDuration = 60;

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function isRunningHandle(v: unknown): v is RunningJobHandle {
	return (
		typeof v === "object" &&
		v !== null &&
		(v as { status?: unknown }).status === "running" &&
		typeof (v as { jobId?: unknown }).jobId === "string"
	);
}

export async function POST(request: AppRequest) {
	const wp = await authorizeHostCloud(request, {
		cost: WORDPRESS_TRANSCRIBE_CREDITS,
		feature: "cloud_compute",
		where: "source-transcribe/offload",
		tool: "source_transcribe",
		trial: "cloud_transcribe",
	});
	if (wp) return wp.ok ? postForHost(request, wp) : hostCloudResponse(wp);
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const upgrade = await featureGateForRequest(request, userId, "cloud_compute", "source-transcribe/offload", {
		trial: "cloud_transcribe",
	});
	if (upgrade) return upgrade;

	// Offload only works when the SaladCloud worker fallback is configured;
	// otherwise the only browser session is the crashing client tab itself.
	if (!isContainerFallbackEnabled()) {
		return Response.json({ available: false });
	}

	let body: {
		provider?: string;
		fileId?: string;
		url?: string;
		mediaType?: string;
		name?: string;
		pipelineId?: string;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (!body.provider || !body.fileId || !body.url) {
		return Response.json(
			{ error: "provider, fileId, and url are required" },
			{ status: 400 },
		);
	}
	// A file on this computer never goes to the cloud worker (it could not read it anyway).
	if (body.provider === "Local" || /^blob:/i.test(body.url)) {
		return Response.json({ error: "A file on this computer is transcribed only on this computer." }, { status: 400 });
	}
	if (body.mediaType !== "video" && body.mediaType !== "audio") {
		return Response.json(
			{ error: "mediaType must be 'video' or 'audio'" },
			{ status: 400 },
		);
	}

	// Asked here and not at the dispatch below, because the parts of a split file are read by its id first.
	try {
		await assertFileJob(getServiceSupabase(), userId, "source_transcribe", { provider: body.provider, fileId: body.fileId });
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}

	// The address our own listing of a HighLevel or My Files file last saw,
	// when the caller may open it (C1e); otherwise the one they sent.
	const url = await indexFirstUrl(
		getServiceSupabase(),
		userId,
		{ provider: body.provider, fileId: body.fileId },
		body.url,
	);

	const args: Record<string, unknown> = {
		provider: body.provider,
		fileId: body.fileId,
		url,
		mediaType: body.mediaType,
		// Force the always-on worker even if this (mobile) tab is "present".
		preferContainer: true,
		// preferContainer only picks the queue. Without this an open tab claims
		// the job, its Whisper fails to load, and the retry runs under a new
		// jobId the client never polls, so the button reports the local error.
		__workerOnly: true,
		// The user asked for the cloud: a Free account may spend a trial credit.
		__trial: true,
	};
	if (body.name) args.name = body.name;
	if (body.pipelineId) args.pipelineId = body.pipelineId;

	// A split source is listed as its part 1, so `body.url` alone would only
	// transcribe the opening slice. Resolve the manifest here — the worker can
	// look it up itself, but passing it explicitly means a failed lookup on the
	// worker can't silently downgrade this to a part-1-only transcript.
	try {
		const { data } = await getServiceSupabase()
			.from("external_media_transcripts")
			.select("parts_json")
			.eq("provider", body.provider)
			.eq("provider_file_id", body.fileId)
			.maybeSingle();
		const manifest = parseManifest(data?.parts_json);
		if (manifest && manifest.parts.length > 1) {
			if (manifest.parts.some((p) => !p.url)) {
				return Response.json(
					{
						error:
							"This source is split into parts but some have no playable URL. Re-upload the source, then retry.",
					},
					{ status: 409 },
				);
			}
			// Pass whole part records — the worker re-parses them with
			// parseManifest, which requires start/end bounds on every part.
			args.parts = manifest.parts;
			args.totalDurationSec = manifest.totalDurationSec;
		}
	} catch (err) {
		console.warn("[source-transcribe/offload] manifest lookup failed:", err);
	}

	try {
		const outcome = await dispatchBrowserJob({
			userId,
			tool: "source_transcribe",
			args,
			handoff: true,
			fileChecked: true,
		});

		if (isRunningHandle(outcome)) {
			return withTrialNote(
				request,
				Response.json({
					available: true,
					status: "running",
					jobId: outcome.jobId,
					progress: outcome.progress ?? null,
				}),
			);
		}
		return withTrialNote(request, Response.json({ available: true, status: "done", result: outcome }));
	} catch (err) {
		if (err instanceof McpToolError) {
			if (err.status === 503) return Response.json({ available: false });
			return Response.json({ error: err.message }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Offload failed" },
			{ status: 500 },
		);
	}
}

export async function GET(request: AppRequest) {
	const wp = await hostSessionForRead(request);
	if (wp) return wp.ok ? getForHost(request, wp.session) : hostCloudResponse(wp);
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const jobId = request.nextUrl.searchParams.get("jobId");
	if (!jobId) {
		return Response.json({ error: "jobId required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	// A retried job reports the retry, and `jobId` tells the client to switch.
	const {
		jobId: reportedJobId,
		row: data,
		error,
	} = await readJobFollowingRetries<{
		status: string;
		progress: unknown;
		result: unknown;
		error: string | null;
	}>(supabase, jobId, userId, "status, progress, result, error");
	if (error) return Response.json({ error }, { status: 500 });
	if (!data) return Response.json({ error: "Job not found" }, { status: 404 });

	return Response.json({
		jobId: reportedJobId,
		status: data.status,
		progress: data.progress ?? null,
		result: data.result ?? null,
		error: data.error ?? null,
	});
}

/**
 * POST for a host session. The grant has reserved the credit; it is
 * kept once a job exists and given back on every path that starts none.
 */
async function postForHost(request: AppRequest, wp: HostCloudGrant): Promise<Response> {
	let recorded = false;
	try {
		if (!isContainerFallbackEnabled()) return Response.json({ available: false });
		let body: { fileId?: unknown; url?: unknown; mediaType?: unknown; name?: unknown };
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		const fileId = hostTranscriptFileId(wp.jobTag, body.fileId);
		if (!fileId) {
			return Response.json({ error: "fileId is required (letters, digits, . _ -)" }, { status: 400 });
		}
		const source = hostSourceUrl(body.url, wp.site.externalId);
		if (!source.ok) return Response.json({ error: source.error }, { status: 400 });
		if (body.mediaType !== "video" && body.mediaType !== "audio") {
			return Response.json({ error: "mediaType must be 'video' or 'audio'" }, { status: 400 });
		}
		const args = wp.tagArgs({
			provider: HOST_TRANSCRIBE_PROVIDER,
			fileId,
			url: source.url,
			mediaType: body.mediaType,
			// As the cookie route: the always-on worker, never a tab (the account
			// owner's open tab must not claim a host user's file).
			preferContainer: true,
			__workerOnly: true,
			// The billing account's Free credits apply as they would to its own click.
			__trial: true,
			...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim().slice(0, 200) } : {}),
		});
		const outcome = await dispatchBrowserJob({
			userId: wp.billingUserId,
			tool: "source_transcribe",
			args,
			handoff: true,
		});
		if (isRunningHandle(outcome)) {
			await wp.record(WORDPRESS_TRANSCRIBE_CREDITS, outcome.jobId);
			recorded = true;
			return wp.note(
				Response.json({ available: true, status: "running", jobId: outcome.jobId, progress: outcome.progress ?? null }),
			);
		}
		await wp.record(WORDPRESS_TRANSCRIBE_CREDITS, null);
		recorded = true;
		const transcript = await readHostTranscript(getServiceSupabase(), HOST_TRANSCRIBE_PROVIDER, fileId);
		return wp.note(Response.json({ available: true, status: "done", result: outcome, transcript }));
	} catch (err) {
		if (err instanceof McpToolError) {
			if (err.status === 503) return Response.json({ available: false });
			return Response.json({ error: err.message }, { status: err.status });
		}
		return Response.json({ error: err instanceof Error ? err.message : "Offload failed" }, { status: 500 });
	} finally {
		if (!recorded) await wp.release();
	}
}

/** GET for a host session: only its own jobs, with the transcript once done. */
async function getForHost(request: AppRequest, session: HostSession): Promise<Response> {
	const jobId = request.nextUrl.searchParams.get("jobId");
	if (!jobId) return Response.json({ error: "jobId required" }, { status: 400 });
	const supabase = getServiceSupabase();
	const {
		jobId: reportedJobId,
		row: data,
		error,
	} = await readHostJobFollowingRetries<{
		status: string;
		progress: unknown;
		result: unknown;
		error: string | null;
	}>(supabase, jobId, session, "status, progress, result, error");
	if (error) return Response.json({ error }, { status: 500 });
	if (!data) return Response.json({ error: "Job not found" }, { status: 404 });
	const args = (data.args ?? {}) as { provider?: unknown; fileId?: unknown };
	const transcript =
		data.status === "done" && isOwnHostTranscript(session, args.provider, args.fileId)
			? await readHostTranscript(supabase, HOST_TRANSCRIBE_PROVIDER, args.fileId as string)
			: null;
	return Response.json({
		jobId: reportedJobId,
		status: data.status,
		progress: data.progress ?? null,
		result: data.result ?? null,
		error: data.error ?? null,
		transcript,
	});
}
