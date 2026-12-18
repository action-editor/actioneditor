/**
 * Who is talking (source_index_speakers): the pass's status on
 * source_vision_index, saving a finished job's voices and turns, labelling the
 * saved face rows with their voice, and reading turns for the previewer.
 * Each voice's face vector lives in the source store (lib/source/store/people.ts,
 * `source-speaker-v1`); its `source_speakers` row holds no vector.
 * Server only (service role); the worker side is workers/ai-image-video/src/speakers.mjs.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { putSpeakers } from "@/lib/source/store/people";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { isStoreUnavailable } from "@/lib/source/store/turbopuffer";
import { clearFaceSpeakers, labelFaceSpeakers } from "./face-speakers";
import { markSpeakersCopied } from "./people-copy";
import type { SpeakerTurn } from "./speaker-shots";
import { clearSpeakerParts } from "./speaker-parts";

export type SpeakersStatus = "none" | "running" | "done" | "failed" | "skipped";

const STATUSES = new Set<string>(["none", "running", "done", "failed", "skipped"]);
const FILE_ID_CHUNK = 100;
const TURN_INSERT_CHUNK = 500;
/** A saved face belongs to a voice at or above this AuraFace likeness (lib/source/vision/math.ts CLUSTER_FACE). */
export const SPEAKER_FACE_MIN = 0.5;

const key = (provider: string, fileId: string) => `${provider}::${fileId}`;

/** Where the pass stands per file (provider::fileId); a file with no row is absent. Throws on a failed read. */
export async function listSpeakerStates(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<Map<string, SpeakersStatus>> {
	const wanted = new Set(files.map((f) => key(f.provider, f.fileId)));
	const ids = [...new Set(files.map((f) => f.fileId))];
	const out = new Map<string, SpeakersStatus>();
	for (let i = 0; i < ids.length; i += FILE_ID_CHUNK) {
		const { data, error } = await supabase
			.from("source_vision_index")
			.select("provider, provider_file_id, speakers_status")
			.in("provider_file_id", ids.slice(i, i + FILE_ID_CHUNK));
		if (error) throw new Error(error.message);
		for (const r of (data ?? []) as Array<Record<string, unknown>>) {
			const k = key(String(r.provider), String(r.provider_file_id));
			if (!wanted.has(k)) continue;
			const s = String(r.speakers_status ?? "none");
			out.set(k, (STATUSES.has(s) ? s : "none") as SpeakersStatus);
		}
	}
	return out;
}

/**
 * Set the pass's status, making the file's index row when it has none (a
 * file can be asked who is talking before anything else ran).
 */
export async function markSpeakersStatus(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		files: Array<{ provider: string; fileId: string }>;
		status: SpeakersStatus;
		model?: string | null;
		error?: string | null;
		pipelineId?: string | null;
	},
): Promise<void> {
	const patch: Record<string, unknown> = {
		speakers_status: opts.status,
		speakers_error: opts.error ? opts.error.slice(0, 500) : null,
	};
	if (opts.model !== undefined) patch.speakers_model = opts.model;
	for (const f of opts.files) {
		const { data: existing, error } = await supabase
			.from("source_vision_index")
			.select("provider")
			.eq("provider", f.provider)
			.eq("provider_file_id", f.fileId)
			.maybeSingle();
		if (error) throw new Error(error.message);
		if (existing) {
			await supabase.from("source_vision_index").update(patch).eq("provider", f.provider).eq("provider_file_id", f.fileId);
			continue;
		}
		await supabase.from("source_vision_index").upsert(
			{
				provider: f.provider,
				provider_file_id: f.fileId,
				user_id: opts.userId,
				status: "none",
				pipeline_id: opts.pipelineId ?? null,
				...patch,
			},
			{ onConflict: "provider,provider_file_id", ignoreDuplicates: true },
		);
		// Another writer may have made the row between the read and the insert.
		await supabase.from("source_vision_index").update(patch).eq("provider", f.provider).eq("provider_file_id", f.fileId);
	}
}

/** The job died: files it left running become failed, and a file another job finished stays done. */
export async function markSpeakersError(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
	error: string,
): Promise<void> {
	for (const f of files) {
		await supabase
			.from("source_vision_index")
			.update({ speakers_status: "failed", speakers_error: error.slice(0, 500) })
			.eq("provider", f.provider)
			.eq("provider_file_id", f.fileId)
			.eq("speakers_status", "running");
	}
}

export type SpeakerVoiceResult = {
	voice: number;
	seconds: number;
	clips: number;
	votes: number;
	embedding: number[] | null;
};

export type SpeakerFileResult = {
	ok: boolean;
	provider: string;
	fileId: string;
	error?: string;
	model?: string;
	durationSec?: number;
	people?: number;
	voices?: SpeakerVoiceResult[];
	turns?: SpeakerTurn[];
	/** Why the voices have no faces though the file has people (the separation merged them). */
	note?: string;
};

/**
 * A file the job already saved as it went (speakerChunk), or one a box that
 * adopted the job skipped because the holder before it saved it.
 */
export type SpeakerSavedFile = {
	ok: true;
	provider: string;
	fileId: string;
	saved?: true;
	resumed?: true;
	people?: number;
	voices?: number;
	turns?: number;
};

export type SpeakerIndexResult = { ok?: boolean; model?: string; files?: Array<SpeakerFileResult | SpeakerSavedFile> };

function alreadySaved(f: SpeakerFileResult | SpeakerSavedFile): f is SpeakerSavedFile {
	return (f as SpeakerSavedFile).saved === true || (f as SpeakerSavedFile).resumed === true;
}

/**
 * One file's voices and turns sent mid-job (speakerChunk): saved like a file
 * of a finished job. Only a finished file comes this way; a failed one waits
 * for the done result, so a box that adopts the job tries it again.
 */
export async function persistSpeakerChunk(opts: {
	supabase: SupabaseClient;
	userId: string;
	chunk: SpeakerFileResult;
}): Promise<void> {
	const { chunk } = opts;
	if (!chunk?.ok || !chunk.provider || !chunk.fileId) throw new Error("a speakers chunk needs a finished file");
	await persistSpeakerResult({
		supabase: opts.supabase,
		userId: opts.userId,
		result: { files: [chunk] },
		files: [{ provider: chunk.provider, fileId: chunk.fileId }],
	});
}

function validTurns(turns: unknown): SpeakerTurn[] {
	if (!Array.isArray(turns)) return [];
	return turns
		.map((t) => ({ voice: Number(t?.voice), start: Number(t?.start), end: Number(t?.end) }))
		.filter((t) => Number.isInteger(t.voice) && t.voice >= 0 && Number.isFinite(t.start) && t.end > t.start);
}

function validEmbedding(raw: unknown): number[] | null {
	if (!Array.isArray(raw) || raw.length !== 512) return null;
	const out = raw.map(Number);
	return out.every(Number.isFinite) ? out : null;
}

/**
 * Save one finished job: each file's voices and turns replace what was saved
 * for it, then its face rows are labelled with their voice. A file the worker
 * failed is marked failed; a file with no turns is skipped (no speech).
 *
 * The voices' faces go to the source store first, replacing the file's voices
 * there in one request, so a voice this run no longer finds loses its record.
 * A store that refuses fails the save and leaves the rows as they were.
 */
export async function persistSpeakerResult(opts: {
	supabase: SupabaseClient;
	userId: string;
	result: SpeakerIndexResult;
	files: Array<{ provider: string; fileId: string }>;
}): Promise<void> {
	const { supabase } = opts;
	const results = new Map((opts.result?.files ?? []).map((f) => [key(f.provider, f.fileId), f]));
	for (const file of opts.files) {
		const found = results.get(key(file.provider, file.fileId));
		// Saved when the file finished (persistSpeakerChunk): nothing left to write.
		if (found && alreadySaved(found)) continue;
		const r = found as SpeakerFileResult | undefined;
		if (!r || !r.ok) {
			await markSpeakersStatus(supabase, {
				userId: opts.userId,
				files: [file],
				status: "failed",
				error: r?.error ?? "the worker returned nothing for this file",
			});
			// The file record carries the pass's status.
			await recordsAfterPass(supabase, [file], "speakers");
			continue;
		}
		const turns = validTurns(r.turns);
		const voices = (r.voices ?? []).filter((v) => Number.isInteger(v.voice) && v.voice >= 0);
		const match = { provider: file.provider, provider_file_id: file.fileId };
		await putSpeakers(
			file,
			voices.map((v) => ({ voice: v.voice, embedding: validEmbedding(v.embedding) })),
			{ model: r.model ?? null },
		);
		await supabase.from("source_speaker_turns").delete().match(match);
		await supabase.from("source_speakers").delete().match(match);
		if (voices.length) {
			const { error } = await supabase.from("source_speakers").insert(
				voices.map((v) => ({
					...match,
					voice: v.voice,
					seconds: Number(v.seconds) || 0,
					clips: Number(v.clips) || 0,
					votes: Number(v.votes) || 0,
					model: r.model ?? null,
				})),
			);
			if (error) throw new Error(`speakers save failed: ${error.message}`);
		}
		for (let i = 0; i < turns.length; i += TURN_INSERT_CHUNK) {
			const { error } = await supabase.from("source_speaker_turns").insert(
				turns.slice(i, i + TURN_INSERT_CHUNK).map((t) => ({ ...match, voice: t.voice, start_sec: t.start, end_sec: t.end })),
			);
			if (error) throw new Error(`speaker turns save failed: ${error.message}`);
		}
		// Every voice the rows name is in the store: none is left for the backfill to copy.
		// Only a shortcut; a file left unmarked is found to have nothing to copy.
		await markSpeakersCopied(supabase, [file]).catch((e) => {
			console.warn("[speakers] store mark not set", e instanceof Error ? e.message : e);
		});
		try {
			await labelFaceSpeakers(supabase, file, SPEAKER_FACE_MIN, { failFast: false });
		} catch (e) {
			// The labels the faces have name the voices of the run before, which
			// this save replaced: a number can now be someone else's. Labels are
			// given only here and when the file's vision index is saved, so until
			// then the faces carry none rather than ones that may be wrong.
			const how = isStoreUnavailable(e) ? "skipped (store unavailable)" : "failed";
			console.warn(`[speakers] face labels ${how}; the earlier labels are cleared`, e instanceof Error ? e.message : e);
			await clearFaceSpeakers(supabase, file).catch((err) => {
				console.warn("[speakers] face labels not cleared", err instanceof Error ? err.message : err);
			});
		}
		await markSpeakersStatus(supabase, {
			userId: opts.userId,
			files: [file],
			status: turns.length ? "done" : "skipped",
			model: r.model ?? null,
			error: turns.length ? (r.note ?? null) : "no speech found",
		});
		// The pieces it was built from are not needed again.
		await clearSpeakerParts(supabase, file);
		// Voices, segment speakers and the faces' voices change together.
		await recordsAfterPass(supabase, [file], "speakers");
	}
}

/** Turns that touch a window, in the file's own seconds. */
export async function readSpeakerTurns(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string },
	window: { fromSec?: number; toSec?: number },
): Promise<SpeakerTurn[]> {
	let q = supabase
		.from("source_speaker_turns")
		.select("voice, start_sec, end_sec")
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId);
	if (window.toSec != null) q = q.lte("start_sec", window.toSec);
	if (window.fromSec != null) q = q.gte("end_sec", window.fromSec);
	const { data, error } = await q.order("start_sec").limit(5000);
	if (error) return [];
	return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
		voice: Number(r.voice),
		start: Number(r.start_sec),
		end: Number(r.end_sec),
	}));
}
