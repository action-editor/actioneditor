/**
 * Put one file's data on a file in an account: its transcript, the person's
 * word edits, clip ideas, and its vision index (faces, looks, objects,
 * on-screen text, captions and look-alike windows) as a browser or another
 * account made them, so moving a pipeline into an account does not transcribe
 * or index again.
 *
 * The data reaches the server as a JSON object the browser put in storage
 * (app/api/pipeline-import/route.ts), so its size is not a request body's.
 * The rows are written by the same steps a worker's results are
 * (persistVisionIndexChunk, finishChunkedVisionIndex, persistMomentChunk,
 * persistSegmentChunk): vectors to the source store first, then the rows.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { persistMomentChunk, markMomentsStatus, sanitizeMomentRows } from "@/lib/source/vision/moments";
import { finishChunkedVisionIndex, persistVisionIndexChunk, type VisionIndexChunk } from "@/lib/source/vision/persist";
import { persistSegmentChunk, SEGMENT_CLIP_MODEL, segmentWindows } from "@/lib/source/vision/segments";
import { isServerLookModel, lookWindowsFromStills, visionChunks } from "./vision-shape";
import type { WorkerAppearanceRow, WorkerFaceRow, WorkerTextRow, WorkerVisionIndexResult } from "@/lib/source/vision/types";

export { isServerLookModel, lookWindowsFromStills, visionChunks };
import { applyNoSpeechGuard } from "@/lib/transcript/no-speech";

export interface FileImportWord {
	text: string;
	start: number;
	end: number;
}

/** What the browser stages for one file. Every section is optional. */
export interface FileImportPayload {
	provider: string;
	fileId: string;
	sourceId?: string | null;
	name: string;
	contentType?: string | null;
	transcript?: Record<string, unknown> | null;
	transcriptEdits?: FileImportWord[] | null;
	clipIdeas?: unknown[] | null;
	vision?: {
		durationSec?: number;
		faceModel?: string | null;
		faces?: WorkerFaceRow[];
		appearance?: WorkerAppearanceRow[];
		objects?: VisionIndexChunk["objects"];
		text?: WorkerTextRow[];
		moments?: unknown[];
		momentsModel?: string | null;
		/** CLIP stills: `times[i]`'s vector is `embeddings[i*dim … (i+1)*dim)`. */
		look?: { model: string; dim: number; times: number[]; embeddings: number[] } | null;
	} | null;
}

export interface FileImportResult {
	sections: string[];
	/** A section that could not be written, with why. The rest were. */
	failed: Array<{ section: string; error: string }>;
	/** A transcript was written: its cards are cut after the reply. */
	transcriptDone: boolean;
}

const wordsOk = (v: unknown): v is FileImportWord[] =>
	Array.isArray(v) &&
	v.every((w) => w && typeof w.text === "string" && typeof w.start === "number" && typeof w.end === "number");

/**
 * Write the payload's sections onto its file. The caller has checked the
 * person can reach the file. A section that fails is named and the rest go on.
 */
export async function importFileData(
	supabase: SupabaseClient,
	userId: string,
	data: FileImportPayload,
	opts: { pipelineId?: string | null } = {},
): Promise<FileImportResult> {
	const { provider, fileId } = data;
	const result: FileImportResult = { sections: [], failed: [], transcriptDone: false };
	const attempt = async (section: string, run: () => Promise<boolean>) => {
		try {
			if (await run()) result.sections.push(section);
		} catch (e) {
			result.failed.push({ section, error: e instanceof Error ? e.message : String(e) });
		}
	};

	await attempt("transcript", async () => {
		const ideas = Array.isArray(data.clipIdeas) && data.clipIdeas.length ? data.clipIdeas : null;
		if (!data.transcript && !ideas) return false;
		const { data: existing, error: readError } = await supabase
			.from("external_media_transcripts")
			.select("created_by")
			.eq("provider", provider)
			.eq("provider_file_id", fileId)
			.maybeSingle();
		if (readError) throw new Error(readError.message);
		const now = new Date().toISOString();
		const row: Record<string, unknown> = {
			provider,
			provider_file_id: fileId,
			filename: data.name || "unknown",
			content_type: data.contentType ?? null,
		};
		if (!existing?.created_by) row.created_by = userId;
		if (data.transcript && typeof data.transcript === "object") {
			const stored = applyNoSpeechGuard(data.transcript as Parameters<typeof applyNoSpeechGuard>[0]) as Record<string, unknown>;
			row.transcript_status = "done";
			row.transcript_updated_at = now;
			row.transcript_json = stored;
			row.transcript_text = typeof stored.text === "string" ? stored.text : null;
			result.transcriptDone = true;
		}
		if (ideas) {
			row.clip_analysis_json = ideas;
			row.clip_analysis_status = "done";
			row.clip_analysis_updated_at = now;
		}
		const { error } = await supabase.from("external_media_transcripts").upsert(row, { onConflict: "provider,provider_file_id" });
		if (error) throw new Error(error.message);
		return true;
	});

	await attempt("word edits", async () => {
		if (!wordsOk(data.transcriptEdits) || !data.transcriptEdits.length) return false;
		const words = data.transcriptEdits.map((w) => ({ text: w.text, start: w.start, end: w.end }));
		const { error } = await supabase.from("transcript_user_edits").upsert(
			{
				user_id: userId,
				source_type: "external",
				source_id: fileId,
				edited_words: words,
				edited_text: words.map((w) => w.text).join(" "),
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,source_type,source_id" },
		);
		if (error) throw new Error(error.message);
		return true;
	});

	const vision = data.vision;
	if (vision) {
		const durationSec = typeof vision.durationSec === "number" && vision.durationSec > 0 ? vision.durationSec : undefined;
		await attempt("vision index", async () => {
			const chunks = visionChunks(
				{ provider, fileId, durationSec, faceModel: vision.faceModel ?? null },
				vision,
			);
			if (!chunks.length) return false;
			for (const chunk of chunks) {
				await persistVisionIndexChunk({ supabase, userId, pipelineId: opts.pipelineId ?? null, chunk });
			}
			const done: WorkerVisionIndexResult = { ok: true, chunked: true, files: [{ provider, fileId, durationSec } as never] };
			await finishChunkedVisionIndex({ supabase, userId, pipelineId: opts.pipelineId ?? null, result: done });
			return true;
		});
		await attempt("captions", async () => {
			const rows = sanitizeMomentRows(vision.moments ?? []);
			const model = (vision.momentsModel ?? "").trim();
			if (!rows.length || !model) return false;
			await persistMomentChunk(supabase, { provider, fileId, model, moments: rows }, { filename: data.name });
			await markMomentsStatus(supabase, { userId, files: [{ provider, fileId }], status: "done", model });
			return true;
		});
		await attempt("look-alike windows", async () => {
			const look = vision.look;
			if (!look || !durationSec || !isServerLookModel(look.model)) return false;
			const windows = lookWindowsFromStills(look, segmentWindows(durationSec));
			if (!windows.length) return false;
			await persistSegmentChunk({
				supabase,
				userId,
				pipelineId: opts.pipelineId ?? null,
				chunk: { provider, fileId, durationSec, model: SEGMENT_CLIP_MODEL, windows },
			});
			return true;
		});
	}
	return result;
}
