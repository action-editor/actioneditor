/**
 * Persist worker vision-index payloads (service role). The box never writes
 * Postgres. Face rows require a detector crop; appearance always writes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type Detection,
	matchPeople,
	PEOPLE_MODEL,
	type PeopleKind,
	type Person,
	putDetections,
	putPeople,
	readDetections,
} from "@/lib/source/store/people";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { isStoreUnavailable, sourceStoreReady } from "@/lib/source/store/turbopuffer";
import {
	faceReindexResultModel,
	faceRunProof,
	isFaceReindexJob,
	noteWithoutReplacement,
	persistFaceReindexChunk,
	replaceLegacyFaces,
	saveFaceReindexChunk,
} from "./face-reindex";
import { labelFaceSpeakers } from "./face-speakers";
import { FACE_MODEL, faceModelNamed, faceModelOf } from "./shared/models";
import { SPEAKER_FACE_MIN } from "./speakers";
import {
	filterCocoLabels,
	cocoLabelForObjectName,
	normalizeCocoLabel,
} from "./coco-labels";
import {
	CLUSTER_APPEARANCE,
	CLUSTER_FACE,
	MIN_APPEARANCE_SCORE,
	MIN_FACE_SCORE,
	faceRowAllowed,
	meanVector,
	unionFindClusters,
	type VisionBox,
} from "./math";
import {
	entityIdFromFileId,
	isEntityVisionProvider,
} from "./entity-refs";
import { type BatchTurn, batchDoneJobFiles, claimBatchFinish, visionBatchOf } from "./batch";
import { keptByFirst, saveIndexRows } from "./index-row";
import type {
	WorkerAppearanceRow,
	WorkerFaceRow,
	WorkerFileIndex,
	WorkerTextRow,
	WorkerVisionIndexResult,
} from "./types";

function fileKey(provider: string, fileId: string): string {
	return `${provider}::${fileId}`;
}

export function sanitizeFaceRows(rows: WorkerFaceRow[] | undefined): WorkerFaceRow[] {
	if (!rows) return [];
	return rows.filter((r) =>
		faceRowAllowed({
			box: r.box,
			embedding: r.embedding,
			frameWidth: r.frameWidth,
			frameHeight: r.frameHeight,
		}),
	);
}

export function sanitizeAppearanceRows(
	rows: WorkerAppearanceRow[] | undefined,
): WorkerAppearanceRow[] {
	if (!rows?.length) return [];
	return rows.filter((r) => Array.isArray(r.embedding) && r.embedding.length === 384);
}

export function sanitizeTextRows(rows: WorkerTextRow[] | undefined): WorkerTextRow[] {
	if (!rows?.length) return [];
	return rows.filter((r) => {
		const b = r?.box;
		return (
			b &&
			[b.x, b.y, b.width, b.height, r.tSec, r.score].every(Number.isFinite) &&
			b.width > 0 &&
			b.height > 0 &&
			Number(r.frameWidth) > 0 &&
			Number(r.frameHeight) > 0
		);
	});
}

function textRowsFor(provider: string, fileId: string, rows: WorkerTextRow[]) {
	return rows.map((r) => ({
		provider,
		provider_file_id: fileId,
		t_sec: r.tSec,
		t_end_sec: Number.isFinite(r.tEndSec) ? (r.tEndSec as number) : null,
		box: r.box,
		score: r.score,
		frame_width: Math.round(r.frameWidth),
		frame_height: Math.round(r.frameHeight),
		text: typeof r.text === "string" && r.text.trim() ? r.text.trim().slice(0, 500) : null,
		text_score: Number.isFinite(r.textScore) ? (r.textScore as number) : null,
	}));
}

/** A finished index, or a pass that has already saved a chunk. */
export const VISION_READ_STATUSES = ["done", "running"] as const;

export type VisionIndexChunk = {
	provider: string;
	fileId: string;
	durationSec?: number;
	/**
	 * Sent by workers and tabs and no longer acted on: nothing clears a file now.
	 * A chunk replaces only the times it writes (clearSavedTimes), which is also
	 * what stops a retry or a resumed run from storing a still twice.
	 */
	replace?: boolean;
	replaceFromSec?: number;
	replaceTextFromSec?: number;
	faces?: WorkerFaceRow[];
	appearance?: WorkerAppearanceRow[];
	objects?: WorkerFileIndex["objects"];
	text?: WorkerTextRow[];
	/**
	 * What made the face vectors. The faces are saved only when it is
	 * FACE_MODEL: a runner that names no face model (one without face models)
	 * or another has them left out, and the rest of the chunk saved
	 * (visionChunkWrite).
	 */
	faceModel?: string;
};

const TIME_BATCH = 200;

/**
 * Remove the index rows at these times, ahead of writing them again. Every
 * other time stays, so a rerun at a new density adds to what is there and a
 * failed rerun loses nothing. Only the index's own text: a caption's on-screen
 * text (source vlm) stays.
 */
async function clearSavedTimes(
	supabase: SupabaseClient,
	provider: string,
	fileId: string,
	times: { stills: number[]; text: number[] },
): Promise<void> {
	const stills = [...new Set(times.stills)];
	for (let i = 0; i < stills.length; i += TIME_BATCH) {
		const batch = stills.slice(i, i + TIME_BATCH);
		for (const table of ["source_face_embeddings", "source_appearance_embeddings", "source_object_tags"]) {
			const { error } = await supabase
				.from(table)
				.delete()
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.in("t_sec", batch);
			if (error) throw new Error(error.message);
		}
	}
	const lines = [...new Set(times.text)];
	for (let i = 0; i < lines.length; i += TIME_BATCH) {
		const { error } = await supabase
			.from("source_text_regions")
			.delete()
			.eq("provider", provider)
			.eq("provider_file_id", fileId)
			.eq("source", "index")
			.in("t_sec", lines.slice(i, i + TIME_BATCH));
		if (error) throw new Error(error.message);
	}
}

export async function persistVisionIndexResult(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	result: WorkerVisionIndexResult;
	avatarIds?: string[];
	objectIds?: string[];
	/** The job's args: a per-file job (`__batchId`) leaves the links to its batch's last job. */
	args?: Record<string, unknown> | null;
	/** The job's id: a face re-index's finish checks its saved faces by it. */
	jobId?: string | null;
}): Promise<{ persisted: number; failed: number }> {
	const result = ofTheJob(opts.result, opts.args);
	if (isFaceReindexJob(opts.args)) return finishFaceReindex({ ...opts, result, inline: true });
	const files = result.files ?? [];
	let persisted = 0;
	let failed = 0;
	for (const file of files) {
		try {
			await persistOneFile({
				supabase: opts.supabase,
				userId: opts.userId,
				pipelineId: opts.pipelineId ?? null,
				file,
				// A box names its face model on each file and on the result, a tab on the result alone.
				faceModel: file.faceModel ?? opts.result.faceModel,
			});
			persisted += 1;
		} catch (e) {
			failed += 1;
			const message = e instanceof Error ? e.message : String(e);
			await saveIndexRows(opts.supabase, "source_vision_index", [
				{
					user_id: opts.userId,
					provider: file.provider,
					provider_file_id: file.fileId,
					pipeline_id: opts.pipelineId ?? null,
					status: "failed",
					error: file.error || message,
				},
			]);
		}
	}
	const doneKeys = files
		.filter((f) => !f.error)
		.map((f) => ({ provider: f.provider, fileId: f.fileId }));
	await linkFinishedFiles(opts, doneKeys);
	// Every file the result named, a failed one too: its file record carries the index's status.
	await recordsAfterPass(
		opts.supabase,
		files.map((f) => ({ provider: f.provider, fileId: f.fileId })),
		"vision index",
	);
	return { persisted, failed };
}

type VisionLinkOptions = {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	avatarIds?: string[];
	objectIds?: string[];
	args?: Record<string, unknown> | null;
};

/**
 * The character rematch over the files a pass finished, then the pipeline's
 * object links. A per-file job (lib/source/vision/batch.ts) does neither
 * itself: its batch's last job does both once, over every file the batch
 * finished, so a photo indexed first still pairs with the videos after it.
 */
async function linkFinishedFiles(
	opts: VisionLinkOptions,
	doneKeys: Array<{ provider: string; fileId: string }>,
): Promise<void> {
	if (visionBatchOf(opts.args)) {
		await finishVisionBatch({ ...opts, args: opts.args ?? null });
		return;
	}
	if (doneKeys.length) {
		await rematchUserFiles(opts.supabase, opts.userId, opts.pipelineId ?? null, doneKeys);
	}
	if (opts.pipelineId && (opts.avatarIds?.length || opts.objectIds?.length)) {
		await linkPipelineEntities({
			supabase: opts.supabase,
			userId: opts.userId,
			pipelineId: opts.pipelineId,
			avatarIds: opts.avatarIds ?? [],
			objectIds: opts.objectIds ?? [],
		});
	}
}

/** Of these files, the ones whose index row is done. */
async function doneIndexFiles(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<Array<{ provider: string; fileId: string }>> {
	const done = new Set<string>();
	for (let i = 0; i < files.length; i += 100) {
		const ids = [...new Set(files.slice(i, i + 100).map((f) => f.fileId))];
		const { data, error } = await supabase
			.from("source_vision_index")
			.select("provider, provider_file_id, status")
			.in("provider_file_id", ids);
		if (error) throw new Error(error.message);
		for (const row of (data ?? []) as Array<Record<string, unknown>>) {
			if (row.status === "done") done.add(fileKey(String(row.provider), String(row.provider_file_id)));
		}
	}
	return files.filter((f) => done.has(fileKey(f.provider, f.fileId)));
}

/**
 * What a pass did once at its end, done by a per-file batch's last job. The
 * others leave it: "wait" while a sibling is live, "taken" when a sibling
 * that ended at the same moment claimed it (claimBatchFinish). The one that
 * runs it rematches every file of the batch whose job and index row are done,
 * then links the pipeline's objects. Both replace the rows a run before them
 * wrote (the new ones written first, then the earlier ones removed), so a
 * second run (a retry joining the batch later) leaves the same rows.
 */
export async function finishVisionBatch(opts: VisionLinkOptions): Promise<BatchTurn> {
	const batch = visionBatchOf(opts.args);
	if (!batch) return "wait";
	const turn = await claimBatchFinish(opts.supabase, opts.args);
	if (turn !== "run") return turn;
	const files = await doneIndexFiles(opts.supabase, await batchDoneJobFiles(opts.supabase, batch.id));
	if (files.length) {
		await rematchUserFiles(opts.supabase, opts.userId, opts.pipelineId ?? null, files);
		// Each job wrote its file's records at its own end; the people are found only now.
		await recordsAfterPass(opts.supabase, files, "vision batch people");
	}
	if (opts.pipelineId && (opts.avatarIds?.length || opts.objectIds?.length)) {
		await linkPipelineEntities({
			supabase: opts.supabase,
			userId: opts.userId,
			pipelineId: opts.pipelineId,
			avatarIds: opts.avatarIds ?? [],
			objectIds: opts.objectIds ?? [],
		});
	}
	return "run";
}

function stringIds(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((id): id is string => typeof id === "string") : [];
}

/**
 * A per-file vision job ended in error (lib/mcp/job-domain-sync.ts). When it
 * was the batch's last, the batch's links run now over what the others did.
 */
export async function finishVisionBatchOnJobEnd(
	supabase: SupabaseClient,
	row: { user_id: string; args: Record<string, unknown> | null },
): Promise<BatchTurn | null> {
	const args = row.args ?? null;
	if (!visionBatchOf(args)) return null;
	return finishVisionBatch({
		supabase,
		userId: row.user_id,
		pipelineId: typeof args?.pipelineId === "string" ? args.pipelineId : null,
		avatarIds: stringIds(args?.avatarIds),
		objectIds: stringIds(args?.objectIds),
		args,
	});
}

/**
 * `VISION_CHUNK_RPC=1`: an index chunk is saved by one persist_vision_chunk
 * call
 * instead of a statement per table. Read at call time.
 */
export function visionChunkRpcEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const raw = String(env.VISION_CHUNK_RPC ?? "").trim().toLowerCase();
	return raw === "1" || raw === "true";
}

type VisionChunkEmbeddingRow = {
	/** Made here, so the row and its record in the source store name each other. */
	id: string;
	provider: string;
	provider_file_id: string;
	t_sec: number;
	box: VisionBox;
	model: string;
};

/**
 * Faces a save leaves out because their runner named no face model, or
 * another than FACE_MODEL (faceModelOf): what it named ("none" for nothing)
 * and how many usable faces it sent.
 */
export type FacesLeftOut = { said: string; count: number };

/** Null when the runner named FACE_MODEL; otherwise its faces are left out (FacesLeftOut). */
function facesLeftOutOf(said: unknown, count: number): FacesLeftOut | null {
	return faceModelOf(said) ? null : { said: faceModelNamed(said), count };
}

/**
 * The one line an index save prints for the faces it left out, whose model
 * is not known to be today's; nothing when it left none out. Never a throw:
 * the rest of what was sent is saved.
 */
function warnFacesLeftOut(file: { provider: string; fileId: string }, left: FacesLeftOut | null): void {
	if (!left?.count) return;
	console.warn(
		`[vision] ${fileKey(file.provider, file.fileId)}: left out ${left.count} faces: the runner's face model is ${left.said}, not ${FACE_MODEL}`,
	);
}

/**
 * What one index chunk writes: the still and text times it clears first
 * (clearSavedTimes), each table's rows exactly as its insert sends them, the
 * face and appearance vectors for the source store (a row carries none), and
 * the chunk's own COCO labels, which join the ones the file already has.
 */
export type VisionChunkWrite = {
	clear: { stills: number[]; text: number[] };
	text: ReturnType<typeof textRowsFor>;
	/** FACE_MODEL's, every row naming it: none when the runner did not name it (`facesLeftOut`). */
	faces: VisionChunkEmbeddingRow[];
	appearance: VisionChunkEmbeddingRow[];
	/** The rows' vectors, by row id: written to the source store, never to Postgres. */
	vectors: { faces: Detection[]; appearance: Detection[] };
	objects: Array<{
		provider: string;
		provider_file_id: string;
		t_sec: number;
		label: string;
		score: number;
		box: VisionBox;
	}>;
	labels: string[];
	/**
	 * Null when the runner named FACE_MODEL. Otherwise it named no face model,
	 * or another, and its faces are left out: vectors of different models are
	 * never compared, so they are not saved under today's name. The rest of
	 * the chunk is written as ever, and only the times it writes are cleared.
	 * Never sent to Postgres.
	 */
	facesLeftOut: FacesLeftOut | null;
};

export function visionChunkWrite(provider: string, fileId: string, chunk: VisionIndexChunk): VisionChunkWrite {
	const sent = sanitizeFaceRows(chunk.faces);
	const facesLeftOut = facesLeftOutOf(chunk.faceModel, sent.length);
	const faces = facesLeftOut ? [] : sent;
	const appearance = sanitizeAppearanceRows(chunk.appearance);
	const objects = (chunk.objects ?? []).filter(
		(o) => o.score >= 0.5 && filterCocoLabels([o.label]).length > 0,
	);
	const text = sanitizeTextRows(chunk.text);
	const faceIds = faces.map(() => crypto.randomUUID());
	const appearanceIds = appearance.map(() => crypto.randomUUID());
	return {
		clear: {
			stills: [...new Set([...faces, ...appearance, ...objects].map((row) => row.tSec))],
			text: [...new Set(text.map((row) => row.tSec))],
		},
		text: textRowsFor(provider, fileId, text),
		faces: faces.map((r, i) => ({
			id: faceIds[i],
			provider,
			provider_file_id: fileId,
			t_sec: r.tSec,
			box: r.box,
			model: FACE_MODEL,
		})),
		appearance: appearance.map((r, i) => ({
			id: appearanceIds[i],
			provider,
			provider_file_id: fileId,
			t_sec: r.tSec,
			box: r.box,
			model: "dinov2_small",
		})),
		vectors: {
			faces: faces.map((r, i) => ({ id: faceIds[i], tSec: r.tSec, embedding: r.embedding })),
			appearance: appearance.map((r, i) => ({ id: appearanceIds[i], tSec: r.tSec, embedding: r.embedding })),
		},
		objects: objects.map((r) => ({
			provider,
			provider_file_id: fileId,
			t_sec: r.tSec,
			label: normalizeCocoLabel(r.label),
			score: r.score,
			box: r.box,
		})),
		labels: filterCocoLabels(objects.map((o) => o.label)),
		facesLeftOut,
	};
}

/**
 * `p` for persist_vision_chunk: the file, the fields of its source_vision_index
 * row, and the chunk's write. Each face row names its model, which the
 * function inserts as it is: the column's default is never used.
 */
export type VisionChunkRpcPayload = Omit<VisionChunkWrite, "vectors" | "facesLeftOut"> & {
	provider: string;
	fileId: string;
	userId: string;
	pipelineId: string | null;
	durationSec: number | null;
};

export function visionChunkRpcPayload(
	provider: string,
	fileId: string,
	write: VisionChunkWrite,
	opts: { userId: string; pipelineId?: string | null; durationSec?: number | null },
): VisionChunkRpcPayload {
	const { vectors: _store, facesLeftOut: _leftOut, ...rows } = write;
	return {
		provider,
		fileId,
		userId: opts.userId,
		pipelineId: opts.pipelineId ?? null,
		durationSec: opts.durationSec ?? null,
		...rows,
	};
}

/**
 * The chunk's face and appearance vectors go to the source store before any
 * row is written, so a row always has its record. The records at the chunk's
 * still times are removed in the same request, as their rows are below. A
 * store that refuses fails the save, and the pass saves the chunk again.
 * The face vectors are FACE_MODEL's (visionChunkWrite leaves out any other).
 *
 * An install with no search store (no turbopuffer key) has nowhere to keep
 * them: the rows are saved without, so captions, objects, on-screen text and
 * who is talking still work, and only matching a face or a look across files
 * does not. Before this the whole index failed there on its first still.
 */
async function storeChunkVectors(
	file: { provider: string; fileId: string },
	write: Pick<VisionChunkWrite, "clear" | "vectors">,
): Promise<void> {
	if (!write.clear.stills.length) return;
	if (!sourceStoreReady()) return;
	await Promise.all([
		putDetections("face", file, write.vectors.faces, write.clear.stills, { model: FACE_MODEL }),
		putDetections("appearance", file, write.vectors.appearance, write.clear.stills),
	]);
}

/**
 * Append one slice of a file. The job stays running until
 * finishChunkedVisionIndex. Search can already see these rows.
 */
export async function persistVisionIndexChunk(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	chunk: VisionIndexChunk;
	/** The holding job's args and id: a face re-index saves its faces alone (face-reindex.ts). */
	args?: Record<string, unknown> | null;
	jobId?: string | null;
}): Promise<void> {
	const { supabase, chunk } = opts;
	const provider = String(chunk.provider ?? "").trim();
	const fileId = String(chunk.fileId ?? "").trim();
	if (!provider || !fileId) throw new Error("vision chunk needs a file");
	const write = visionChunkWrite(provider, fileId, chunk);
	if (isFaceReindexJob(opts.args)) {
		await persistFaceReindexChunk(supabase, { provider, fileId }, chunk, write, { id: opts.jobId, args: opts.args });
		return;
	}
	// Faces whose model is not today's are left out; the rest of the chunk is saved.
	warnFacesLeftOut({ provider, fileId }, write.facesLeftOut);
	await storeChunkVectors({ provider, fileId }, write);
	const [{ user_id: userId }] = await keptByFirst(supabase, "source_vision_index", [
		{ user_id: opts.userId, provider, provider_file_id: fileId },
	]);
	if (visionChunkRpcEnabled()) {
		// One call and one transaction. On any error the writes below run
		// instead; they clear the chunk's times first, so a call that committed
		// before its reply was lost is not stored twice.
		let failure: string;
		try {
			const { error } = await supabase.rpc("persist_vision_chunk", {
				p: visionChunkRpcPayload(provider, fileId, write, {
					userId,
					pipelineId: opts.pipelineId,
					durationSec: chunk.durationSec,
				}),
			});
			if (!error) return;
			failure = error.message;
		} catch (e) {
			failure = e instanceof Error ? e.message : String(e);
		}
		console.warn(`[source-vision/persist] persist_vision_chunk failed, saving table by table: ${failure}`);
	}
	await clearSavedTimes(supabase, provider, fileId, write.clear);
	if (write.text.length) {
		const { error } = await supabase.from("source_text_regions").insert(write.text);
		if (error) throw new Error(error.message);
	}
	if (write.faces.length) {
		const { error } = await supabase.from("source_face_embeddings").insert(write.faces);
		if (error) throw new Error(error.message);
	}
	if (write.appearance.length) {
		const { error } = await supabase.from("source_appearance_embeddings").insert(write.appearance);
		if (error) throw new Error(error.message);
	}
	if (write.objects.length) {
		const { error } = await supabase.from("source_object_tags").insert(write.objects);
		if (error) throw new Error(error.message);
	}
	const { data: prev } = await supabase
		.from("source_vision_index")
		.select("labels")
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	const prior = Array.isArray(prev?.labels) ? (prev.labels as string[]) : [];
	const labels = filterCocoLabels([...prior.map((label) => String(label)), ...write.labels]);
	await markChunkSaved(supabase, {
		user_id: userId,
		provider,
		provider_file_id: fileId,
		pipeline_id: opts.pipelineId ?? null,
		labels,
		duration_sec: chunk.durationSec ?? null,
	});
}

/**
 * The file's row after a chunk: its labels and length, and running, unless
 * its pass is already done. A chunk that lands after its job's finish (a
 * save that committed late, or a report that reached a job already done)
 * used to set a done row back to running with `indexed_at` still set, which
 * nothing ever cleared (2026-11-12, SharedStorage 6ab61d38). Each statement
 * decides on the row as it is when it runs, so a finish between them wins.
 */
async function markChunkSaved(
	supabase: SupabaseClient,
	row: {
		user_id: string;
		provider: string;
		provider_file_id: string;
		pipeline_id: string | null;
		labels: string[];
		duration_sec: number | null;
	},
): Promise<void> {
	const running = await supabase
		.from("source_vision_index")
		.update({ ...row, status: "running", error: null })
		.eq("provider", row.provider)
		.eq("provider_file_id", row.provider_file_id)
		.or("status.is.null,status.neq.done")
		.select("provider");
	if (running.error) throw new Error(running.error.message);
	if (running.data?.length) return;
	// No row, or a done one: add it running if it is missing, else keep it done.
	const added = await supabase
		.from("source_vision_index")
		.upsert({ ...row, status: "running", error: null }, { onConflict: "provider,provider_file_id", ignoreDuplicates: true })
		.select("provider");
	if (added.error) throw new Error(added.error.message);
	if (added.data?.length) return;
	const kept = await supabase
		.from("source_vision_index")
		.update(row)
		.eq("provider", row.provider)
		.eq("provider_file_id", row.provider_file_id);
	if (kept.error) throw new Error(kept.error.message);
}

/**
 * The running job among `jobs` that names the file, in `args.files[]` (an
 * index job) or `args.file` (a media_understand job on one source file),
 * with its pipeline. The tab's persist route (app/api/source-vision/persist)
 * accepts a chunk only while such a job exists, and takes the pipeline from
 * it. With `tools`, only a job whose `tool` is one of them counts, so select
 * `tool` beside `args`.
 */
export function jobHoldingFile(
	jobs: Array<{ tool?: unknown; args?: unknown }>,
	provider: string,
	fileId: string,
	tools?: string | readonly string[],
): { pipelineId: string | null } | null {
	const allowed =
		tools === undefined ? null : new Set<unknown>(typeof tools === "string" ? [tools] : tools);
	for (const job of jobs) {
		if (allowed && !allowed.has(job.tool)) continue;
		const args = (job.args ?? {}) as { files?: unknown; file?: unknown; pipelineId?: unknown };
		const named = [...(Array.isArray(args.files) ? args.files : []), args.file] as Array<
			{ provider?: unknown; fileId?: unknown } | null | undefined
		>;
		if (named.some((f) => f?.provider === provider && f?.fileId === fileId)) {
			return { pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null };
		}
	}
	return null;
}

/**
 * A finished job's result, with only the files the job was given: a runner's
 * answer says which file each part of it is about. A caller with no job (an
 * import that has checked its file) passes no args.
 */
function ofTheJob(result: WorkerVisionIndexResult, args: Record<string, unknown> | null | undefined): WorkerVisionIndexResult {
	if (!args || !result.files) return result;
	return { ...result, files: result.files.filter((f) => jobHoldingFile([{ args }], f.provider, f.fileId)) };
}

/** Mark a chunked pass done. Rows were already written still-by-still. */
export async function finishChunkedVisionIndex(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	result: WorkerVisionIndexResult;
	avatarIds?: string[];
	objectIds?: string[];
	/** The job's args: a per-file job (`__batchId`) leaves the links to its batch's last job. */
	args?: Record<string, unknown> | null;
	/** The job's id: a face re-index's finish checks its saved faces by it. */
	jobId?: string | null;
}): Promise<{ persisted: number; failed: number }> {
	const result = ofTheJob(opts.result, opts.args);
	if (isFaceReindexJob(opts.args)) return finishFaceReindex({ ...opts, result, inline: false });
	const files = result.files ?? [];
	let persisted = 0;
	let failed = 0;
	for (const file of files) {
		if (file.error) {
			failed += 1;
			await saveIndexRows(opts.supabase, "source_vision_index", [
				{
					user_id: opts.userId,
					provider: file.provider,
					provider_file_id: file.fileId,
					pipeline_id: opts.pipelineId ?? null,
					status: "failed",
					error: file.error,
				},
			]);
			continue;
		}
		const { error } = await saveIndexRows(opts.supabase, "source_vision_index", [
			{
				user_id: opts.userId,
				provider: file.provider,
				provider_file_id: file.fileId,
				pipeline_id: opts.pipelineId ?? null,
				status: "done",
				duration_sec: file.durationSec ?? null,
				indexed_at: new Date().toISOString(),
				error: null,
			},
		]);
		if (error) {
			failed += 1;
			continue;
		}
		await labelSavedFaces(opts.supabase, file);
		persisted += 1;
	}
	const doneKeys = files
		.filter((f) => !f.error)
		.map((f) => ({ provider: f.provider, fileId: f.fileId }));
	await linkFinishedFiles(opts, doneKeys);
	// Chunks were saved as the box went; the records are written once, here, from all of them.
	await recordsAfterPass(
		opts.supabase,
		files.map((f) => ({ provider: f.provider, fileId: f.fileId })),
		"vision index",
	);
	return { persisted, failed };
}

/**
 * The end of a face re-index (face-reindex.ts): each file's earlier faces go
 * once its new ones are all in, and its people, matches, voices and labels
 * are found again, from the new model's faces alone. `inline`: a result that
 * carries its rows (nothing was saved chunk by chunk), whose faces are saved
 * here first. Nothing marks the file done or failed: its index stands as it
 * was. A file that cannot be finished keeps its earlier faces, which is what
 * the driver queues again. A file whose earlier faces went without
 * replacement (the new model found none, or few, on a run shown whole) is
 * logged so and noted on the job's result.
 */
async function finishFaceReindex(opts: {
	supabase: SupabaseClient;
	userId: string;
	result: WorkerVisionIndexResult;
	jobId?: string | null;
	inline: boolean;
}): Promise<{ persisted: number; failed: number }> {
	const { supabase, userId } = opts;
	const files = opts.result.files ?? [];
	const model = faceReindexResultModel(opts.result);
	if (model !== FACE_MODEL) {
		console.warn(
			`[vision] face re-index ${opts.jobId ?? ""}: the runner's face model is ${faceModelNamed(model)}, not ${FACE_MODEL}: the earlier faces stay`,
		);
		return { persisted: 0, failed: files.length };
	}
	let persisted = 0;
	let failed = 0;
	const changed: Array<{ provider: string; fileId: string }> = [];
	for (const file of files) {
		const ref = { provider: file.provider, fileId: file.fileId };
		const key = fileKey(ref.provider, ref.fileId);
		try {
			if (file.error) throw new Error(file.error);
			let saved: { jobId: string; faces: number } | null = null;
			if (opts.inline) {
				await saveFaceReindexChunk(
					supabase,
					ref,
					visionChunkWrite(ref.provider, ref.fileId, {
						...ref,
						faces: file.faces,
						appearance: file.appearance,
						objects: file.objects,
						faceModel: file.faceModel ?? opts.result.faceModel,
					}),
				);
			} else {
				const found = (file as { faceCount?: unknown }).faceCount;
				if (!opts.jobId || typeof found !== "number" || !Number.isFinite(found)) {
					throw new Error("the result does not say how many faces the runner found");
				}
				saved = { jobId: opts.jobId, faces: found };
			}
			const outcome = await replaceLegacyFaces(supabase, ref, {
				saved,
				proof: faceRunProof(opts.result, file),
				rematch: async (touched) =>
					rematchUserFiles(supabase, userId, null, [...touched, ...(await faceEntityFilesToRefresh(supabase, userId, touched))], {
						faceModel: FACE_MODEL,
					}),
			});
			if (outcome.withoutReplacement) {
				console.log(
					`[vision] face re-index of ${key} done without replacement: ${outcome.withoutReplacement} earlier faces removed, the new model found ${outcome.faces} (job ${opts.jobId ?? "?"})`,
					JSON.stringify(outcome),
				);
				if (opts.jobId) {
					await noteWithoutReplacement(supabase, opts.jobId, ref, outcome).catch((e) => {
						console.warn(`[vision] face re-index of ${key}: the job's note was not written`, e instanceof Error ? e.message : e);
					});
				}
			} else console.log(`[vision] face re-index of ${key} done`, JSON.stringify(outcome));
			persisted += 1;
			if (outcome.faces || outcome.legacyRows) changed.push(ref);
		} catch (e) {
			failed += 1;
			console.warn(`[vision] face re-index of ${key} kept the earlier faces: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	// Only the faces changed: the rewrite costs the frame and person records whose faces did.
	await recordsAfterPass(supabase, changed, "face re-index");
	return { persisted, failed };
}

/**
 * The user's reference photos (avatar, object) to match again after one of
 * their videos has its faces found again: only a photo's own matches name an
 * avatar (`avatar_id`), and a photo indexed with the new face model never
 * matched the video's earlier faces. A photo whose faces are still the
 * earlier model's waits for its own re-index: matched now, it would lose the
 * matches it has to the user's other videos.
 */
async function faceEntityFilesToRefresh(
	supabase: SupabaseClient,
	userId: string,
	touched: Array<{ provider: string; fileId: string }>,
): Promise<Array<{ provider: string; fileId: string }>> {
	if (touched.every((t) => isEntityVisionProvider(t.provider))) return [];
	const done = new Set(touched.map((t) => fileKey(t.provider, t.fileId)));
	const out: Array<{ provider: string; fileId: string }> = [];
	for (const k of await userIndexedFiles(supabase, userId)) {
		const at = k.indexOf("::");
		const ref = { provider: k.slice(0, at), fileId: k.slice(at + 2) };
		if (!isEntityVisionProvider(ref.provider) || done.has(k)) continue;
		const has = async (current: boolean) => {
			let q = supabase.from("source_face_embeddings").select("id").eq("provider", ref.provider).eq("provider_file_id", ref.fileId);
			q = current ? q.eq("model", FACE_MODEL) : q.neq("model", FACE_MODEL);
			const { data, error } = await q.limit(1);
			if (error) throw new Error(`source_face_embeddings: ${error.message}`);
			return (data ?? []).length > 0;
		};
		if ((await has(true)) && !(await has(false))) out.push(ref);
	}
	return out;
}

async function persistOneFile(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string | null;
	file: WorkerFileIndex;
	/** What the runner says made the file's face vectors: its faces are saved only when it is FACE_MODEL. */
	faceModel: string | undefined;
}): Promise<void> {
	const { supabase, userId, pipelineId, file } = opts;
	if (file.error) {
		await saveIndexRows(supabase, "source_vision_index", [
			{
				user_id: userId,
				provider: file.provider,
				provider_file_id: file.fileId,
				pipeline_id: pipelineId,
				status: "failed",
				error: file.error,
			},
		]);
		return;
	}

	// As a chunk's (visionChunkWrite): faces whose model is not today's are left out, and the rest saved.
	const sent = sanitizeFaceRows(file.faces);
	const facesLeftOut = facesLeftOutOf(opts.faceModel, sent.length);
	const faces = facesLeftOut ? [] : sent;
	warnFacesLeftOut(file, facesLeftOut);
	const appearance = sanitizeAppearanceRows(file.appearance);
	const objects = (file.objects ?? []).filter(
		(o) => o.score >= 0.5 && filterCocoLabels([o.label]).length > 0,
	);
	const { data: saved } = await supabase
		.from("source_vision_index")
		.select("labels")
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId)
		.maybeSingle();
	const labels = filterCocoLabels([
		...(Array.isArray(saved?.labels) ? (saved.labels as unknown[]).map(String) : []),
		...objects.map((o) => o.label),
	]);
	const text = sanitizeTextRows(file.text);

	const stills = [...faces, ...appearance, ...objects].map((row) => row.tSec);
	const faceIds = faces.map(() => crypto.randomUUID());
	const appearanceIds = appearance.map(() => crypto.randomUUID());
	await storeChunkVectors(file, {
		clear: { stills, text: [] },
		vectors: {
			faces: faces.map((r, i) => ({ id: faceIds[i], tSec: r.tSec, embedding: r.embedding })),
			appearance: appearance.map((r, i) => ({ id: appearanceIds[i], tSec: r.tSec, embedding: r.embedding })),
		},
	});
	await clearSavedTimes(supabase, file.provider, file.fileId, {
		stills,
		text: text.map((row) => row.tSec),
	});
	if (text.length) {
		await supabase
			.from("source_text_regions")
			.insert(textRowsFor(file.provider, file.fileId, text));
	}

	if (faces.length) {
		await supabase.from("source_face_embeddings").insert(
			faces.map((r, i) => ({
				id: faceIds[i],
				provider: file.provider,
				provider_file_id: file.fileId,
				t_sec: r.tSec,
				box: r.box,
				model: FACE_MODEL,
			})),
		);
	}
	if (appearance.length) {
		await supabase.from("source_appearance_embeddings").insert(
			appearance.map((r, i) => ({
				id: appearanceIds[i],
				provider: file.provider,
				provider_file_id: file.fileId,
				t_sec: r.tSec,
				box: r.box,
				model: "dinov2_small",
			})),
		);
	}
	if (objects.length) {
		await supabase.from("source_object_tags").insert(
			objects.map((r) => ({
				provider: file.provider,
				provider_file_id: file.fileId,
				t_sec: r.tSec,
				label: normalizeCocoLabel(r.label),
				score: r.score,
				box: r.box,
			})),
		);
	}

	await saveIndexRows(supabase, "source_vision_index", [
		{
			user_id: userId,
			provider: file.provider,
			provider_file_id: file.fileId,
			pipeline_id: pipelineId,
			status: "done",
			labels,
			duration_sec: file.durationSec ?? null,
			indexed_at: new Date().toISOString(),
			error: null,
		},
	]);
	await labelSavedFaces(supabase, file);
}

/**
 * Face rows saved after the file's voices were (an index still writing when
 * the who-is-talking pass finished, or a re-index) carry no voice: the labels
 * are written once, when the voices are saved. Label them again now that every
 * face is in. Nothing happens for a file with no voices.
 *
 * When the store does not answer, the labels already there stay: the voices
 * did not change, so they still name the right person, and the new faces are
 * left without one (a save of the voices clears labels it cannot redo instead).
 */
async function labelSavedFaces(supabase: SupabaseClient, file: { provider: string; fileId: string }): Promise<void> {
	try {
		await labelFaceSpeakers(supabase, file, SPEAKER_FACE_MIN, { failFast: false });
	} catch (err) {
		const how = isStoreUnavailable(err) ? "skipped (store unavailable)" : "failed";
		console.warn(`[vision] face labels after the index ${how}`, err instanceof Error ? err.message : err);
	}
}

const FILE_ID_CHUNK = 100;
const PAGE_ROWS = 1000;

/**
 * Every row of `table` for these file ids. PostgREST caps one response at
 * 1000 rows, so an unfiltered select silently drops most of a large table.
 */
export async function selectRowsForFiles(
	supabase: SupabaseClient,
	table: string,
	columns: string,
	fileIds: string[],
): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	const unique = [...new Set(fileIds)];
	for (let i = 0; i < unique.length; i += FILE_ID_CHUNK) {
		const ids = unique.slice(i, i + FILE_ID_CHUNK);
		for (let from = 0; ; from += PAGE_ROWS) {
			const { data, error } = await supabase
				.from(table)
				.select(columns)
				.in("provider_file_id", ids)
				.order("provider_file_id")
				.order("t_sec")
				.range(from, from + PAGE_ROWS - 1);
			if (error) throw new Error(error.message);
			const rows = (data ?? []) as unknown as Record<string, unknown>[];
			out.push(...rows);
			if (rows.length < PAGE_ROWS) break;
		}
	}
	return out;
}

/**
 * Every file the user indexed (`provider::fileId`), a page at a time: a user
 * past PostgREST's 1000 rows would otherwise be matched against the first
 * 1000 files only. A read that fails throws: it is not "no files", and both
 * callers replace a file's matches with the ones found.
 */
async function userIndexedFiles(
	supabase: SupabaseClient,
	userId: string,
): Promise<Set<string>> {
	const out = new Set<string>();
	for (let from = 0; ; from += PAGE_ROWS) {
		const { data, error } = await supabase
			.from("source_vision_index")
			.select("provider, provider_file_id")
			.eq("user_id", userId)
			.in("status", [...VISION_READ_STATUSES])
			.order("provider_file_id")
			.order("provider")
			.range(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(`source_vision_index: ${error.message}`);
		const rows = (data ?? []) as Array<{ provider: unknown; provider_file_id: unknown }>;
		for (const r of rows) out.add(fileKey(String(r.provider), String(r.provider_file_id)));
		if (rows.length < PAGE_ROWS) break;
	}
	return out;
}

function fileIdsOf(keys: Set<string>): string[] {
	return [...keys].map((k) => k.slice(k.indexOf("::") + 2));
}

/** Ids per `.in("id", …)` when earlier rows are removed, so request URLs stay short. */
const ROW_ID_CHUNK = 100;

/** The ids of the rows these columns pick (`isNull`: and this column is null), a page at a time. */
async function rowIds(
	supabase: SupabaseClient,
	table: string,
	eq: Record<string, string>,
	isNull?: string,
): Promise<string[]> {
	const ids: string[] = [];
	for (let from = 0; ; from += PAGE_ROWS) {
		let q = supabase.from(table).select("id");
		for (const [column, value] of Object.entries(eq)) q = q.eq(column, value);
		if (isNull) q = q.is(isNull, null);
		const { data, error } = await q.order("id").range(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(`${table}: ${error.message}`);
		const rows = (data ?? []) as Array<{ id: unknown }>;
		for (const r of rows) if (r.id != null) ids.push(String(r.id));
		if (rows.length < PAGE_ROWS) break;
	}
	return ids;
}

/**
 * Put `rows` in place of the rows with the `earlier` ids: the new rows go in
 * first, in one insert, and only then are the earlier ones removed. So a
 * write that fails throws with the earlier rows still there, never fewer
 * than before; when only the removal fails, they stand beside the new ones
 * until the next replace removes both sets' extras.
 */
async function replaceRows(
	supabase: SupabaseClient,
	table: string,
	earlier: readonly string[],
	rows: ReadonlyArray<Record<string, unknown>>,
): Promise<void> {
	if (rows.length) {
		const { error } = await supabase.from(table).insert(rows);
		if (error) throw new Error(`${table}: ${error.message}`);
	}
	for (let i = 0; i < earlier.length; i += ROW_ID_CHUNK) {
		const { error } = await supabase.from(table).delete().in("id", earlier.slice(i, i + ROW_ID_CHUNK));
		if (error) throw new Error(`${table}: ${error.message}`);
	}
}

/** Detections read to find a file's people; a longer file is thinned evenly, as a person is on many stills. */
export const PEOPLE_SAMPLE = 3000;

/** The people in these detections: each cluster's mean vector and first time. */
export function peopleOf(kind: PeopleKind, rows: Array<{ tSec: number; embedding: number[] }>): Person[] {
	const clusters = unionFindClusters(
		rows.map((r) => r.embedding),
		kind === "face" ? CLUSTER_FACE : CLUSTER_APPEARANCE,
	);
	const groups = new Map<number, { embs: number[][]; tSecs: number[] }>();
	clusters.forEach((c, i) => {
		const g = groups.get(c) ?? { embs: [], tSecs: [] };
		g.embs.push(rows[i].embedding);
		g.tSecs.push(rows[i].tSec);
		groups.set(c, g);
	});
	return [...groups].map(([cluster, g]) => ({
		cluster,
		tSec: g.tSecs[0] ?? 0,
		count: g.embs.length,
		embedding: meanVector(g.embs),
	}));
}

/**
 * The detections one model made. A file indexed again after the face model
 * changed can hold both for a while: the current model's are used when it
 * has any, the earlier model's otherwise.
 */
export function oneModel<T extends { model: string }>(kind: PeopleKind, rows: T[]): { model: string; rows: T[] } {
	const current = PEOPLE_MODEL[kind];
	const model = rows.some((r) => r.model === current) ? current : (rows[0]?.model ?? current);
	return { model, rows: rows.filter((r) => r.model === model) };
}

/**
 * Find a file's people from its detections in the source store and save
 * them there (one record a person), replacing the file's earlier people.
 * `model` is what made their vectors: one model's (oneModel), or with
 * `opts.model` that model's alone, so a file with none of its detections is
 * left with no people. A read of the detections that fails throws before
 * anything is saved; `failFast: false` sends it even while the store's
 * breaker holds reads.
 */
export async function rebuildFilePeople(
	kind: PeopleKind,
	file: { provider: string; fileId: string },
	opts: { failFast?: boolean; model?: string } = {},
): Promise<{ people: Person[]; model: string }> {
	const { model: only, ...read } = opts;
	const detections = await readDetections(kind, file, PEOPLE_SAMPLE, read);
	const { model, rows } = only ? { model: only, rows: detections.filter((r) => r.model === only) } : oneModel(kind, detections);
	const people = peopleOf(kind, rows);
	await putPeople(kind, file, people, { model });
	return { people, model };
}

/** The files a user's matches may name: every indexed file of theirs. */
async function userMatchFiles(supabase: SupabaseClient, userId: string): Promise<Array<{ provider: string; fileId: string }>> {
	return [...(await userIndexedFiles(supabase, userId))].map((k) => {
		const at = k.indexOf("::");
		return { provider: k.slice(0, at), fileId: k.slice(at + 2) };
	});
}

export async function rematchUserFiles(
	supabase: SupabaseClient,
	userId: string,
	pipelineId: string | null,
	touched: Array<{ provider: string; fileId: string }>,
	/**
	 * `faceModel`: the touched files' face people are found from that model's
	 * faces alone, never from an earlier model's they still hold (a face
	 * re-index, face-reindex.ts, whose earlier faces are about to go).
	 */
	opts: { faceModel?: string } = {},
): Promise<void> {
	const pairs: Array<{
		from_provider: string;
		from_file_id: string;
		from_cluster_id: number;
		to_provider: string;
		to_file_id: string;
		to_t_sec: number;
		score: number;
		kind: "face" | "appearance";
		pipeline_id: string | null;
		avatar_id: string | null;
	}> = [];
	const objectPairs: Array<{
		object_id: string;
		provider: string;
		provider_file_id: string;
		t_sec: number;
		score: number;
		pipeline_id: string | null;
	}> = [];

	// Each touched file's people are found again and saved; each is then
	// matched against the people of the user's other files in the store. A
	// reference photo (avatar, object) is matched to videos, never to another
	// reference.
	//
	// This runs once, when a pass is saved, and nothing runs it again but the
	// file's next index. So its store reads are sent even while the store's
	// breaker holds reads (failFast: false): a breaker opened by a few failed
	// searches does not cost the file its people and matches. A store that
	// really does not answer fails these reads by itself, and the rematch
	// throws here, before any earlier match is removed below.
	const others = (await userMatchFiles(supabase, userId)).filter((f) => !isEntityVisionProvider(f.provider));
	const consider = async (kind: PeopleKind, minScore: number) => {
		for (const a of touched) {
			const only = kind === "face" ? opts.faceModel : undefined;
			const { people, model } = await rebuildFilePeople(kind, a, { failFast: false, ...(only ? { model: only } : {}) });
			if (!people.length) continue;
			const candidates = others.filter((b) => !(b.provider === a.provider && b.fileId === a.fileId));
			const found = await matchPeople(
				kind,
				people.map((p) => p.embedding),
				candidates,
				minScore,
				{ model, failFast: false },
			);
			people.forEach((person, i) => {
				for (const b of found[i]) {
					pairs.push({
						from_provider: a.provider,
						from_file_id: a.fileId,
						from_cluster_id: person.cluster,
						to_provider: b.provider,
						to_file_id: b.fileId,
						to_t_sec: b.tSec,
						score: b.score,
						kind,
						pipeline_id: pipelineId,
						avatar_id: a.provider === "avatar" ? entityIdFromFileId(a.fileId) : null,
					});
					if (a.provider === "object" && kind === "appearance") {
						objectPairs.push({
							object_id: entityIdFromFileId(a.fileId),
							provider: b.provider,
							provider_file_id: b.fileId,
							t_sec: b.tSec,
							score: b.score,
							pipeline_id: pipelineId,
						});
					}
				}
			});
		}
	};
	await consider("face", MIN_FACE_SCORE);
	await consider("appearance", MIN_APPEARANCE_SCORE);

	// Every match is worked out: only now are the files' earlier ones replaced,
	// the new ones written before the earlier ones go (replaceRows).
	const earlier: string[] = [];
	for (const t of touched) {
		const scope: Record<string, string> = { from_provider: t.provider, from_file_id: t.fileId };
		if (pipelineId) scope.pipeline_id = pipelineId;
		earlier.push(...(await rowIds(supabase, "source_character_matches", scope)));
	}
	const objectIds = [...new Set(objectPairs.map((p) => p.object_id))];
	const earlierObjects: string[] = [];
	for (const objectId of objectIds) {
		earlierObjects.push(...(await rowIds(supabase, "source_object_file_matches", { object_id: objectId }, "coco_label")));
	}
	await replaceRows(supabase, "source_character_matches", earlier, pairs);
	await replaceRows(supabase, "source_object_file_matches", earlierObjects, objectPairs);
}

export async function linkPipelineEntities(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	avatarIds: string[];
	objectIds: string[];
}): Promise<void> {
	const { supabase, userId, pipelineId, avatarIds, objectIds } = opts;
	if (objectIds.length) {
		const { data: objects } = await supabase
			.from("user_objects")
			.select("id, name")
			.in("id", objectIds);
		// Read once, for the first object with a COCO label: the same for every object.
		let allowed: Set<string> | null = null;
		let tags: Record<string, unknown>[] = [];
		for (const obj of objects ?? []) {
			const coco = cocoLabelForObjectName(String(obj.name ?? ""));
			if (!coco) continue;
			if (!allowed) {
				allowed = await userIndexedFiles(supabase, userId);
				tags = await selectRowsForFiles(
					supabase,
					"source_object_tags",
					"provider, provider_file_id, t_sec, score, label",
					fileIdsOf(allowed),
				);
			}
			const indexed = allowed;
			// Every match of the object is replaced, the new ones written before the earlier ones go.
			const earlier = await rowIds(supabase, "source_object_file_matches", { object_id: String(obj.id) });
			const rows = tags
				.filter(
					(t) =>
						normalizeCocoLabel(String(t.label)) === coco &&
						indexed.has(fileKey(String(t.provider), String(t.provider_file_id))),
				)
				.map((t) => ({
					object_id: obj.id,
					coco_label: coco,
					provider: t.provider,
					provider_file_id: t.provider_file_id,
					t_sec: t.t_sec,
					score: t.score,
					pipeline_id: pipelineId,
				}));
			await replaceRows(supabase, "source_object_file_matches", earlier, rows);
		}
	}

	void avatarIds;
}

export async function markVisionRunning(
	supabase: SupabaseClient,
	userId: string,
	files: Array<{ provider: string; fileId: string }>,
	pipelineId?: string | null,
): Promise<void> {
	if (!files.length) return;
	await saveIndexRows(
		supabase,
		"source_vision_index",
		files.map((f) => ({
			user_id: userId,
			provider: f.provider,
			provider_file_id: f.fileId,
			pipeline_id: pipelineId ?? null,
			status: "running",
			error: null,
		})),
		{ starts: true },
	);
}

/**
 * The job died. Rows it left at running become failed so the next select
 * re-queues them. A file another job already finished stays done.
 */
export async function markVisionError(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
	error: string,
): Promise<void> {
	for (const f of files) {
		await supabase
			.from("source_vision_index")
			.update({ status: "failed", error: error.slice(0, 500) })
			.eq("provider", f.provider)
			.eq("provider_file_id", f.fileId)
			.eq("status", "running");
	}
}

export async function persistUserGroup(opts: {
	supabase: SupabaseClient;
	userId: string;
	provider: string;
	folderId?: string | null;
	fileIds: string[];
}): Promise<void> {
	if (opts.fileIds.length < 2) return;
	await opts.supabase.from("source_user_groups").insert({
		user_id: opts.userId,
		provider: opts.provider,
		folder_id: opts.folderId ?? null,
		file_ids: opts.fileIds,
	});
}
