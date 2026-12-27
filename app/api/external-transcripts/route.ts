import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { fileStanding, holdsProviderSource, listReadableTranscriptFileIds, othersFiles } from "@/lib/media/access";
import { fromRecorderLink, resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { identitySplitParts } from "@/lib/source/identity-write";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { getServiceSupabase } from "@/lib/supabase/service";
import { transcriptWriteVerdict } from "@/lib/transcript/write-reach";
import { applyNoSpeechGuard, isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import { fileTranscript } from "@/lib/transcript/file";

/**
 * External Media Transcripts
 *
 * Persists transcripts for files from external providers (GHL, SharedStorage).
 * Files are identified by provider + provider_file_id (stable IDs, not URLs).
 *
 * GET  /api/external-transcripts?provider=HighLevel&fileIds=id1,id2,id3[&sourceId=...][&full=id1][&clips=1]
 *   Batch lookup transcript statuses for multiple files. With `full`, only the
 *   ids it names come back with their transcript, clip ideas and vision frames;
 *   the rest carry status and parts alone. A caller that shows one file out of
 *   a folder of a hundred (the previewer) then reads one transcript, not a
 *   hundred: an hour of speech is megabytes of word timings per file. With
 *   `clips=1`, every file comes back with its clip ideas and parts and without
 *   its transcript: what a video run reads just before it starts.
 *
 * PATCH /api/external-transcripts
 *   Save a transcript result for an external file.
 *   Body: { provider, providerFileId, sourceId?, filename, contentType?, status, transcript?, error? }
 *   A recorder link may save the parts its own long take was split into (lib/upload/chunked.ts
 *   registerPartsManifest), and nothing else here.
 *
 * Both are scoped to files the caller can reach. The table is keyed only by
 * (provider, provider_file_id) with no per-row owner beyond `created_by`, so
 * without that scoping any signed-in user who knew a file id could read the full
 * transcript of someone else's video, or overwrite it.
 *
 * `sourceId` is optional and only widens the answer: it names the HighLevel
 * location the ids were listed under, which lets a colleague who can
 * browse that location see transcripts produced by someone else instead of
 * redoing them. Callers that don't send it fall back to narrower rules.
 */

/** All a recorder link's write may carry: where the parts are, never what a file says. */
const PARTS_WRITE_KEYS: ReadonlySet<string> = new Set(["provider", "providerFileId", "filename", "parts"]);

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

/**
 * A run that transcribed every chunk but whose final {status:"done"} write was
 * overtaken by a straggling {status:"processing"} patch still holds the whole
 * transcript. Report those rows as done so a complete transcript isn't hidden
 * behind the Transcribe button or rejected as "no completed transcript".
 * Rows that stopped part-way keep their real status so resume still works.
 */
function effectiveTranscriptStatus(row: Record<string, unknown>): string {
	const status = row.transcript_status as string;
	if (status === "done") return isStaleNoSpeechTranscript(row.transcript_json) ? "none" : status;
	if (status !== "processing" || !row.transcript_json) return status;
	const done = (row.transcript_chunks_done as number) ?? 0;
	const total = (row.transcript_chunks_total as number) ?? 0;
	if (!(total > 0 && done >= total)) return status;
	return isStaleNoSpeechTranscript(row.transcript_json) ? "none" : "done";
}

/**
 * A row's transcript as the GET reports it. A Whisper hallucination saved
 * before the no-speech guard ("You" over a music video) reads as no
 * transcript at all, so the Transcribe button and source_transcribe's reuse
 * check run Whisper again (and the new write stores it as no speech).
 */
function reportedTranscript(row: Record<string, unknown>): {
	transcript_status: string;
	transcript_json: unknown;
	transcript_text: string | undefined;
} {
	const status = effectiveTranscriptStatus(row);
	const stale = status === "none" && row.transcript_status !== "none";
	return {
		transcript_status: status,
		transcript_json: stale ? null : row.transcript_json,
		transcript_text: stale ? undefined : (row.transcript_text as string | undefined),
	};
}

// ─── GET (batch lookup) ──────────────────────────────────────────────────────

/** What a file outside `full` is read with: no transcript, clip ideas or frames. */
const LIGHT_COLUMNS =
	"provider_file_id, transcript_status, transcript_error, transcript_chunks_done, transcript_chunks_total, clip_analysis_status, clip_analysis_chunks_done, clip_analysis_chunks_total, parts_json";

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const provider = searchParams.get("provider");
	const fileIdsRaw = searchParams.get("fileIds");

	if (!provider || !fileIdsRaw) {
		return Response.json(
			{ error: "provider and fileIds required" },
			{ status: 400 },
		);
	}

	const fileIds = fileIdsRaw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (fileIds.length === 0) {
		return Response.json({ items: {} });
	}

	// Cap at 100 to prevent abuse
	if (fileIds.length > 100) {
		return Response.json(
			{ error: "Too many fileIds (max 100)" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	const allowed = await listReadableTranscriptFileIds(
		supabase,
		userId,
		provider,
		fileIds,
		searchParams.get("sourceId"),
	);
	if (allowed.size === 0) {
		return Response.json({ items: {} });
	}

	// `full` narrows which ids are read with their heavy columns; `clips=1` reads none that way.
	const clipsOnly = searchParams.get("clips") === "1";
	const fullParam = clipsOnly ? "" : searchParams.get("full");
	const wanted = fullParam === null ? null : new Set(fullParam.split(",").map((s) => s.trim()).filter(Boolean));
	const heavyIds = Array.from(allowed).filter((id) => !wanted || wanted.has(id));
	const lightIds = Array.from(allowed).filter((id) => wanted && !wanted.has(id));

	const [heavy, light] = await Promise.all([
		heavyIds.length
			? fileTranscript(supabase, "external_media_transcripts", "provider_file_id, transcript_status, transcript_json, transcript_text, transcript_error, transcript_updated_at, transcript_chunks_done, transcript_chunks_total, clip_analysis_status, clip_analysis_json, clip_analysis_chunks_done, clip_analysis_chunks_total, parts_json, vision_frames")
					.eq("provider", provider)
					.in("provider_file_id", heavyIds)
			: Promise.resolve({ data: [], error: null }),
		lightIds.length
			? fileTranscript(supabase, "external_media_transcripts", clipsOnly ? `${LIGHT_COLUMNS}, clip_analysis_json` : LIGHT_COLUMNS)
					.eq("provider", provider)
					.in("provider_file_id", lightIds)
			: Promise.resolve({ data: [], error: null }),
	]);
	const error = heavy.error ?? light.error;
	const data = (heavy.data ?? []) as Record<string, unknown>[];

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	// Build a map: fileId → transcript info
	const items: Record<
		string,
		{
			transcript_status: string;
			transcript_json?: unknown;
			transcript_text?: string;
			transcript_error?: string;
			/** When the row's transcript was last written: the previewer tells a run still going from one that stopped. */
			transcript_updated_at?: string | null;
			/** How far a run that stopped part-way got (lib/transcript/page-resume.ts). */
			transcript_chunks_done?: number;
			transcript_chunks_total?: number;
			clip_analysis_status?: string;
			clip_analysis_json?: unknown;
			clip_analysis_chunks_done?: number;
			clip_analysis_chunks_total?: number;
			parts_json?: unknown;
			vision_frames?: unknown;
		}
	> = {};
	for (const row of data ?? []) {
		items[row.provider_file_id as string] = {
			...reportedTranscript(row),
			transcript_error: row.transcript_error as string | undefined,
			transcript_updated_at: (row.transcript_updated_at as string | null) ?? null,
			transcript_chunks_done: (row.transcript_chunks_done as number) ?? 0,
			transcript_chunks_total: (row.transcript_chunks_total as number) ?? 0,
			clip_analysis_status: (row.clip_analysis_status as string) || "none",
			clip_analysis_json: row.clip_analysis_json,
			clip_analysis_chunks_done: (row.clip_analysis_chunks_done as number) ?? 0,
			clip_analysis_chunks_total:
				(row.clip_analysis_chunks_total as number) ?? 0,
			parts_json: row.parts_json ?? null,
			vision_frames: row.vision_frames ?? null,
		};
	}
	// Status and parts only. Without the transcript the no-speech and
	// finished-chunks corrections cannot be made, so the status is as stored.
	for (const row of (light.data ?? []) as Record<string, unknown>[]) {
		items[row.provider_file_id as string] = {
			transcript_status: (row.transcript_status as string) || "none",
			transcript_error: row.transcript_error as string | undefined,
			clip_analysis_status: (row.clip_analysis_status as string) || "none",
			...(clipsOnly ? { clip_analysis_json: row.clip_analysis_json } : {}),
			clip_analysis_chunks_done: (row.clip_analysis_chunks_done as number) ?? 0,
			clip_analysis_chunks_total: (row.clip_analysis_chunks_total as number) ?? 0,
			parts_json: row.parts_json ?? null,
		};
	}

	const filename = searchParams.get("filename")?.trim() ?? "";
	if (filename) {
		const { adoptReusableTranscript } = await import(
			"@/lib/pipeline/agent/existing-transcripts"
		);
		for (const id of heavyIds) {
			const item = items[id];
			if (item?.transcript_status === "done" && item.transcript_json) continue;
			const adopted = await adoptReusableTranscript({
				supabase,
				userId,
				provider,
				fileId: id,
				filename,
			});
			if (!adopted) continue;
			items[id] = {
				transcript_status: "done",
				transcript_json: adopted.transcript_json,
				transcript_text: adopted.transcript_text ?? undefined,
				clip_analysis_status: item?.clip_analysis_status ?? "none",
				clip_analysis_json: item?.clip_analysis_json,
				clip_analysis_chunks_done: item?.clip_analysis_chunks_done ?? 0,
				clip_analysis_chunks_total: item?.clip_analysis_chunks_total ?? 0,
				parts_json: item?.parts_json ?? null,
			};
		}
	}

	return Response.json({ items });
}

// ─── PATCH (save result) ─────────────────────────────────────────────────────

export async function PATCH(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const body = await request.json();
	if (fromRecorderLink(request) && !Object.keys(body ?? {}).every((key) => PARTS_WRITE_KEYS.has(key))) {
		return Response.json({ error: "A recorder link saves the parts of its own take only" }, { status: 403 });
	}
	const {
		providerFileId,
		filename,
		contentType,
		status,
		transcript,
		error: transcriptError,
		chunksDone,
		chunksTotal,
		clipAnalysis,
		clipAnalysisStatus,
		clipAnalysisChunksDone,
		clipAnalysisChunksTotal,
		parts,
	} = body;
	const provider = body.provider;

	// A `parts`-only write (registering a logical multi-part source) doesn't
	// carry a transcript status; allow it without one.
	if (!provider || !providerFileId || (!status && parts === undefined)) {
		return Response.json(
			{ error: "provider, providerFileId, and status required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	// The account that claimed the row writes it; anyone else needs reach, and
	// so does the write that claims a row, a new one or one with no
	// `created_by` (every transcript written before that column existed): the
	// claimant reads the row from then on, and a split upload's parts are
	// proven against them (C7). A parts manifest of the file's own upload is
	// the claimant's alone (lib/transcript/write-reach.ts).
	//
	// A row that cannot be read is not taken for an unclaimed one.
	const { data: existingRow, error: existingError } = await supabase
		.from("external_media_transcripts")
		.select("provider_file_id, created_by")
		.eq("provider", provider)
		.eq("provider_file_id", providerFileId)
		.maybeSingle();
	if (existingError) {
		return Response.json({ error: existingError.message }, { status: 500 });
	}
	const verdict = await transcriptWriteVerdict(
		{
			userId,
			provider,
			fileId: providerFileId,
			sourceId: typeof body.sourceId === "string" ? body.sourceId : null,
			claimedBy: (existingRow?.created_by as string | null | undefined) || null,
			parts,
		},
		{
			readable: (fileIds, sourceId) => listReadableTranscriptFileIds(supabase, userId, provider, fileIds, sourceId),
			holdsSource: () => holdsProviderSource(supabase, userId, provider),
			othersOf: (fileIds) => othersFiles(supabase, userId, fileIds),
		},
	);
	if (!verdict.ok) {
		return Response.json({ error: verdict.error }, { status: verdict.status });
	}

	// Upsert: create or update the record
	const updates: Record<string, unknown> = {
		provider,
		provider_file_id: providerFileId,
		filename: filename ?? "unknown",
		content_type: contentType ?? null,
	};

	// Claim an unowned row (new, or written before created_by existed), reach
	// checked above, so later chunk writes and reads can be authorized without
	// re-deriving reach. So is a row that an account nothing links to the writer
	// claimed for a file in the writer's own folder or location: the claimant
	// reads what is written, and has no part in this file.
	if (!existingRow?.created_by) {
		updates.created_by = userId;
	} else if (existingRow.created_by !== userId) {
		const standing = await fileStanding(supabase, userId, [providerFileId]).catch(() => null);
		if (standing?.get(providerFileId) === "held") updates.created_by = userId;
	}

	if (status) {
		updates.transcript_status = status;
		updates.transcript_updated_at = new Date().toISOString();
	}

	// Logical multi-part source manifest (see the external_transcripts_parts migration).
	if (parts !== undefined) {
		updates.parts_json = parts;
	}

	if (transcript) {
		// A finished transcript that is only Whisper's stock words over music
		// or silence ("You", "Thank you.") is saved as no speech.
		const stored =
			status === "done" && typeof transcript === "object"
				? applyNoSpeechGuard(transcript)
				: transcript;
		updates.transcript_json = stored;
		updates.transcript_text = stored.text ?? null;
		if (stored.noSpeech === true && clipAnalysis === undefined) {
			// Nothing to clip: a finished empty analysis keeps pipelines off it.
			updates.clip_analysis_status = "done";
			updates.clip_analysis_json = [];
			updates.clip_analysis_updated_at = new Date().toISOString();
		}
	}

	if (transcriptError) {
		updates.transcript_error = transcriptError;
	}

	if (status === "processing") {
		// For processing, we need to increment the attempt counter
		const { data: existing } = await supabase
			.from("external_media_transcripts")
			.select("transcript_attempts")
			.eq("provider", provider)
			.eq("provider_file_id", providerFileId)
			.maybeSingle();
		updates.transcript_attempts =
			((existing?.transcript_attempts as number) ?? 0) + 1;
	}

	// Chunk progress for resumable transcription
	if (typeof chunksDone === "number") {
		updates.transcript_chunks_done = chunksDone;
	}
	if (typeof chunksTotal === "number") {
		updates.transcript_chunks_total = chunksTotal;
	}

	// Clip analysis persistence
	if (clipAnalysis !== undefined) {
		updates.clip_analysis_json = clipAnalysis;
		updates.clip_analysis_status = clipAnalysisStatus || "done";
		updates.clip_analysis_updated_at = new Date().toISOString();
	} else if (clipAnalysisStatus) {
		updates.clip_analysis_status = clipAnalysisStatus;
		updates.clip_analysis_updated_at = new Date().toISOString();
	}

	// Clip analysis chunk progress (for crash recovery / resume)
	if (typeof clipAnalysisChunksDone === "number") {
		updates.clip_analysis_chunks_done = clipAnalysisChunksDone;
	}
	if (typeof clipAnalysisChunksTotal === "number") {
		updates.clip_analysis_chunks_total = clipAnalysisChunksTotal;
	}

	if (Array.isArray(body.visionFrames)) {
		const { normalizeVisionFrames } = await import(
			"@/lib/vision/clip-fallback"
		);
		updates.vision_frames = normalizeVisionFrames(body.visionFrames);
	}

	const { error: upsertError } = await supabase
		.from("external_media_transcripts")
		.upsert(updates, {
			onConflict: "provider,provider_file_id",
		});

	if (upsertError) {
		return Response.json({ error: upsertError.message }, { status: 500 });
	}

	// A split upload's later parts join part 1's file at their starts (C7,
	// SOURCE_IDENTITY_WRITE; lib/source/identity-write.ts). It never throws:
	// the manifest is saved either way.
	if (parts !== undefined && parts !== null) {
		await identitySplitParts(supabase, { provider, fileId: providerFileId }, parts, { what: "split upload", userId });
	}

	// The file's records follow a finished transcript and saved ideas
	// (lib/source/store/write.ts, SOURCE_STORE_WRITE; written after the reply).
	if ((status === "done" && transcript && typeof transcript === "object") || clipAnalysis !== undefined) {
		await recordsAfterPass(supabase, [{ provider, fileId: providerFileId }], "tab transcript");
	}

	// A finished transcript is cut into cards (lib/cards) once the reply has
	// gone: rules only, no model, and a failure costs nothing but the cards.
	if (status === "done" && transcript && typeof transcript === "object") {
		const { after } = await import("@/src/web/http");
		after(async () => {
			const { ensureFileCards } = await import("@/lib/cards/store");
			await ensureFileCards(supabase, userId, { provider, fileId: providerFileId, name: filename });
		});
	}

	return Response.json({ ok: true });
}
