import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { isFaceReindexJob } from "@/lib/source/vision/face-reindex";
import { momentChunkFromBody, persistMomentChunk } from "@/lib/source/vision/moments";
import { jobHoldingFile, persistVisionIndexChunk, type VisionIndexChunk } from "@/lib/source/vision/persist";
import { momentsResumeSince } from "@/lib/source/vision/reindex";
import { loadSavedVisionResume, noteVisionIndexReach } from "@/lib/source/vision/saved-resume";
import { persistSegmentChunk, type SegmentChunk } from "@/lib/source/vision/segments";
import { loadSpeakerParts, SPEAKER_PART_TOOL, saveSpeakerPart, speakerPartFromBody } from "@/lib/source/vision/speaker-parts";
import { persistSpeakerChunk, type SpeakerFileResult } from "@/lib/source/vision/speakers";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

/**
 * POST /api/source-vision/persist { chunk, reach? } | { segmentChunk } | { resumeFor } | { momentChunk } | { speakerChunk } | { speakerPart } | { speakerPartsFor }
 *
 * The tab's equivalent of the worker PATCH's `visionChunk` and
 * `momentChunk` (app/api/worker/jobs/route.ts): one slice of a file's index,
 * or one chunk of its moments ({ provider, fileId, model, moments }), saved
 * before the job is done so a closed tab keeps what it did. The caller is
 * the signed-in user; a slice is accepted only while one of their running
 * `source_index_vision` jobs holds that file (the pipeline comes from that
 * job's args, not the body), and a moments chunk only while one of their
 * running index, moments or media_understand jobs does.
 *
 * A file resumes inside itself in a tab as on a box. `reach` beside a chunk
 * ({ stills, text, counts, complete }) is how far the saved rows of that file
 * go, kept on its index row the way a box's running result is
 * (noteVisionIndexReach). `segmentChunk` is some of a file's sentence windows
 * (incremental, the last one complete), accepted only while one of the user's
 * running `source_index_segments` jobs holds the file. `resumeFor`
 * { tool, provider, fileId } reads back where that file's pass got to
 * ({ ok, resume }, the shape of a box's `args.resume`), for the job that
 * holds it; a reindex counts only what it wrote itself.
 *
 * Who is talking (packages/actioneditor-editor/services/browser-speakers/), accepted
 * only while one of the user's running `source_index_speakers` jobs holds the
 * file: `speakerChunk` is one finished file's voices and turns, saved as the
 * worker PATCH saves a box's; `speakerPart` is the people count or one
 * separated piece of a file's sound; `speakerPartsFor` { provider, fileId }
 * reads the saved parts back ({ ok, parts }) so the file resumes inside
 * itself (lib/source/vision/speaker-parts.ts). A reindex reads only the parts
 * it wrote itself.
 */

/** The passes a tab may read its place in a file back for. */
const RESUME_TOOLS = ["source_index_vision", "source_index_segments"];

/** Running jobs whose files a moments chunk may be saved for. */
const MOMENT_HOLDERS = ["source_index_vision", "source_index_moments", "media_understand"];

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: {
		chunk?: VisionIndexChunk;
		reach?: { stills?: unknown; text?: unknown; counts?: unknown; complete?: unknown };
		segmentChunk?: SegmentChunk;
		resumeFor?: { tool?: unknown; provider?: unknown; fileId?: unknown };
		momentChunk?: unknown;
		speakerChunk?: SpeakerFileResult;
		speakerPart?: unknown;
		speakerPartsFor?: { provider?: unknown; fileId?: unknown };
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	if (body.momentChunk !== undefined) {
		const moments = momentChunkFromBody(body.momentChunk);
		if (!moments) {
			return Response.json({ error: "momentChunk with provider, fileId and model required" }, { status: 400 });
		}
		const { data: jobs } = await supabase
			.from("mcp_jobs")
			.select("tool, args")
			.eq("user_id", userId)
			.in("tool", MOMENT_HOLDERS)
			.eq("status", "running");
		if (!jobHoldingFile(jobs ?? [], moments.provider, moments.fileId, MOMENT_HOLDERS)) {
			return Response.json({ ok: false, saved: false, error: "no running job holds this file" }, { status: 409 });
		}
		try {
			await persistMomentChunk(supabase, moments);
		} catch (e) {
			console.warn("[source-vision/persist] moments failed", e);
			return Response.json({ ok: false, saved: false }, { status: 500 });
		}
		return Response.json({ ok: true, saved: true });
	}
	if (body.speakerChunk !== undefined || body.speakerPart !== undefined || body.speakerPartsFor !== undefined) {
		const part = body.speakerPart !== undefined ? speakerPartFromBody(body.speakerPart) : null;
		const ref = part ?? body.speakerChunk ?? body.speakerPartsFor;
		const provider = typeof ref?.provider === "string" ? ref.provider.trim() : "";
		const fileId = typeof ref?.fileId === "string" ? ref.fileId.trim() : "";
		if (!provider || !fileId || (body.speakerPart !== undefined && !part)) {
			return Response.json({ error: "a speakers part or file with provider and fileId required" }, { status: 400 });
		}
		const { data: jobs } = await supabase
			.from("mcp_jobs")
			.select("tool, args, created_at")
			.eq("user_id", userId)
			.eq("tool", SPEAKER_PART_TOOL)
			.eq("status", "running");
		const holder = (jobs ?? []).find((job) => jobHoldingFile([job], provider, fileId, SPEAKER_PART_TOOL));
		if (!holder) {
			return Response.json({ ok: false, saved: false, error: "no running speakers job holds this file" }, { status: 409 });
		}
		try {
			if (body.speakerPartsFor !== undefined) {
				const parts = await loadSpeakerParts(supabase, { provider, fileId, createdSince: momentsResumeSince(holder) });
				return Response.json({ ok: true, parts });
			}
			if (part) {
				await saveSpeakerPart(supabase, part);
			} else if (body.speakerChunk?.ok) {
				await persistSpeakerChunk({ supabase, userId, chunk: { ...body.speakerChunk, provider, fileId } });
			} else {
				return Response.json({ error: "speakerChunk must be a finished file" }, { status: 400 });
			}
		} catch (e) {
			console.warn("[source-vision/persist] speakers failed", e);
			return Response.json({ ok: false, saved: false }, { status: 500 });
		}
		return Response.json({ ok: true, saved: true });
	}
	if (body.resumeFor !== undefined || body.segmentChunk !== undefined) {
		const ref = body.segmentChunk ?? body.resumeFor;
		const provider = typeof ref?.provider === "string" ? ref.provider.trim() : "";
		const fileId = typeof ref?.fileId === "string" ? ref.fileId.trim() : "";
		const tool = body.segmentChunk !== undefined ? "source_index_segments" : String(body.resumeFor?.tool ?? "");
		if (!provider || !fileId || !RESUME_TOOLS.includes(tool)) {
			return Response.json({ error: "an index or segments file with provider and fileId required" }, { status: 400 });
		}
		const { data: jobs } = await supabase
			.from("mcp_jobs")
			.select("tool, args, created_at")
			.eq("user_id", userId)
			.eq("tool", tool)
			.eq("status", "running");
		// The user's own pass before a face re-index of the same file (lib/source/vision/face-reindex.ts).
		const holding = (jobs ?? []).filter((j) => jobHoldingFile([j], provider, fileId, tool));
		const job = holding.find((j) => !isFaceReindexJob(j.args)) ?? holding[0];
		const holder = job ? jobHoldingFile([job], provider, fileId, tool) : null;
		if (!job || !holder) {
			return Response.json({ ok: false, saved: false, error: "no running job holds this file" }, { status: 409 });
		}
		if (body.resumeFor !== undefined) {
			const resume = await loadSavedVisionResume(supabase, {
				tool,
				args: { ...((job.args ?? {}) as Record<string, unknown>), files: [{ provider, fileId }] },
				createdAt: job.created_at as string | null,
			});
			return Response.json({ ok: true, resume });
		}
		try {
			await persistSegmentChunk({
				supabase,
				userId,
				pipelineId: holder.pipelineId,
				chunk: { ...(body.segmentChunk as SegmentChunk), provider, fileId, incremental: true },
			});
		} catch (e) {
			console.warn("[source-vision/persist] segment chunk failed", e);
			return Response.json({ ok: false, saved: false }, { status: 500 });
		}
		return Response.json({ ok: true, saved: true });
	}
	const chunk = body.chunk;
	const provider = String(chunk?.provider ?? "").trim();
	const fileId = String(chunk?.fileId ?? "").trim();
	if (!chunk || !provider || !fileId) {
		return Response.json({ error: "chunk with provider and fileId required" }, { status: 400 });
	}
	const { data: jobs } = await supabase
		.from("mcp_jobs")
		.select("id, tool, args")
		.eq("user_id", userId)
		.eq("tool", "source_index_vision")
		.eq("status", "running");
	// The user's own index before a face re-index of the same file: a chunk of
	// theirs saved as a face re-index's would keep its faces alone.
	const holdingJobs = (jobs ?? []).filter((j) => jobHoldingFile([j], provider, fileId, "source_index_vision"));
	const holderJob = holdingJobs.find((j) => !isFaceReindexJob(j.args)) ?? holdingJobs[0];
	const holder = holderJob ? jobHoldingFile([holderJob], provider, fileId, "source_index_vision") : null;
	if (!holderJob || !holder) {
		return Response.json({ ok: false, saved: false, error: "no running index job holds this file" }, { status: 409 });
	}
	try {
		await persistVisionIndexChunk({
			supabase,
			userId,
			pipelineId: holder.pipelineId,
			chunk: { ...chunk, provider, fileId },
			args: (holderJob.args ?? null) as Record<string, unknown> | null,
			jobId: String(holderJob.id),
		});
	} catch (e) {
		console.warn("[source-vision/persist] chunk failed", e);
		return Response.json({ ok: false, saved: false }, { status: 500 });
	}
	// How far the file's saved rows go, for a tab or a box that picks it up
	// again. After the chunk: a reach with no rows behind it is never kept.
	// A face re-index notes none (it starts every file over).
	if (body.reach && typeof body.reach === "object" && !isFaceReindexJob(holderJob.args)) {
		const k = `${provider}::${fileId}`;
		const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
		const stills = num(body.reach.stills);
		const text = num(body.reach.text);
		await noteVisionIndexReach(supabase, String(holderJob.id), {
			partial: true,
			...(body.reach.complete === true ? { doneFiles: [{ provider, fileId }] } : {}),
			...(stills != null ? { doneStills: { [k]: stills } } : {}),
			...(text != null ? { doneText: { [k]: text } } : {}),
			...(body.reach.counts && typeof body.reach.counts === "object" ? { doneCounts: { [k]: body.reach.counts } } : {}),
		}).catch((e) => console.warn("[source-vision/persist] reach failed", e));
	}
	return Response.json({ ok: true, saved: true });
}
