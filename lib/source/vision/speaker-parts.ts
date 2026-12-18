/**
 * Who is talking, saved as it goes (source_speaker_parts): the people counted
 * from a file's stills and each separated piece of its sound, so a run that
 * stops resumes inside the file. A box saves and reads through the worker
 * routes (app/api/worker/jobs, app/api/worker/speaker-parts), a tab through
 * app/api/source-vision/persist. The shapes and the rule for which saved
 * part still counts are the runners' (lib/source/vision/shared/speakers-core.ts
 * SavedSpeakerParts, partsStamp); this file stores them and hands them back.
 *
 * Working state: clearSpeakerParts removes a file's rows once its voices
 * and turns are saved (lib/source/vision/speakers.ts persistSpeakerResult).
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export type SpeakerPartKind = "people" | "chunk";

export interface SpeakerPart {
	provider: string;
	fileId: string;
	kind: SpeakerPartKind;
	idx: number;
	stamp: string;
	payload: Record<string, unknown>;
}

/** What a runner reads back: lib/source/vision/shared/speakers-core.ts SavedSpeakerParts. */
export interface SavedSpeakerPartsBody {
	people: { stamp: string; payload: Record<string, unknown> } | null;
	chunks: Record<number, { stamp: string; payload: Record<string, unknown> }>;
}

/** A three-hour file is 36 pieces; a piece's turns and voiceprints are a few KB. */
export const SPEAKER_PART_MAX_IDX = 400;
export const SPEAKER_PART_MAX_BYTES = 512 * 1024;

/** A part from a request body, or null when it is not one. */
export function speakerPartFromBody(raw: unknown): SpeakerPart | null {
	const o = raw as Record<string, unknown> | null | undefined;
	if (!o || typeof o !== "object") return null;
	const provider = typeof o.provider === "string" ? o.provider.trim() : "";
	const fileId = typeof o.fileId === "string" ? o.fileId.trim() : "";
	const kind = o.kind === "people" || o.kind === "chunk" ? o.kind : null;
	const idx = Number(o.idx ?? 0);
	const stamp = typeof o.stamp === "string" ? o.stamp.trim() : "";
	const payload = o.payload;
	if (!provider || !fileId || !kind || !stamp || stamp.length > 200) return null;
	if (!Number.isInteger(idx) || idx < 0 || idx > SPEAKER_PART_MAX_IDX || (kind === "people" && idx !== 0)) return null;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
	if (JSON.stringify(payload).length > SPEAKER_PART_MAX_BYTES) return null;
	return { provider, fileId, kind, idx, stamp, payload: payload as Record<string, unknown> };
}

/** Save one part, replacing the one in its place. Throws on a failed write. */
export async function saveSpeakerPart(supabase: SupabaseClient, part: SpeakerPart): Promise<void> {
	const { error } = await supabase.from("source_speaker_parts").upsert(
		{
			provider: part.provider,
			provider_file_id: part.fileId,
			kind: part.kind,
			idx: part.idx,
			stamp: part.stamp,
			payload: part.payload,
			created_at: new Date().toISOString(),
		},
		{ onConflict: "provider,provider_file_id,kind,idx" },
	);
	if (error) throw new Error(`speaker part save failed: ${error.message}`);
}

/**
 * A file's saved parts. `createdSince` (ISO) leaves out older ones: a
 * reindex reads only what it wrote itself (lib/source/vision/reindex.ts).
 */
export async function loadSpeakerParts(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string; createdSince?: string | null },
): Promise<SavedSpeakerPartsBody> {
	let query = supabase
		.from("source_speaker_parts")
		.select("kind, idx, stamp, payload")
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId)
		.order("idx", { ascending: true })
		.limit(SPEAKER_PART_MAX_IDX + 2);
	if (ref.createdSince) query = query.gte("created_at", ref.createdSince);
	const { data, error } = await query;
	if (error) throw new Error(`speaker parts read failed: ${error.message}`);
	const out: SavedSpeakerPartsBody = { people: null, chunks: {} };
	for (const row of (data ?? []) as Array<Record<string, unknown>>) {
		const part = { stamp: String(row.stamp ?? ""), payload: (row.payload ?? {}) as Record<string, unknown> };
		if (row.kind === "people") out.people = part;
		else if (row.kind === "chunk" && Number.isInteger(Number(row.idx))) out.chunks[Number(row.idx)] = part;
	}
	return out;
}

/** Remove a file's parts: its voices and turns are saved, or the pass starts over. */
export async function clearSpeakerParts(supabase: SupabaseClient, ref: { provider: string; fileId: string }): Promise<void> {
	const { error } = await supabase.from("source_speaker_parts").delete().match({ provider: ref.provider, provider_file_id: ref.fileId });
	if (error) console.warn("[speakers] parts clear failed", error.message);
}

/** The speakers job among `jobs` that names the file may save and read its parts. */
export const SPEAKER_PART_TOOL = "source_index_speakers";
