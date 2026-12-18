/**
 * The shapes a move puts a browser's vision data in before the server writes
 * it (file-import.ts). Pure: no database, no store, so it is tested alone.
 */

import type { VisionIndexChunk } from "@/lib/source/vision/persist";
import type { WorkerAppearanceRow, WorkerFaceRow, WorkerTextRow } from "@/lib/source/vision/types";

/** The unit mean of `count` vectors of `dim` floats laid end to end (meanUnitVector in segments.ts). */
function unitMean(vectors: ArrayLike<number>, dim: number, count: number): number[] {
	const sum = new Array<number>(dim).fill(0);
	for (let i = 0; i < count; i++) for (let d = 0; d < dim; d++) sum[d] += vectors[i * dim + d];
	const norm = Math.hypot(...sum);
	return norm > 0 ? sum.map((v) => v / norm) : sum;
}

/** Rows per vision write: one write's rows are all at whole stills, never split across two. */
const ROWS_PER_CHUNK = 400;

type TimedRow = { tSec: number };

/**
 * The vision rows in writes of about ROWS_PER_CHUNK, each holding every row
 * at its times: a write clears the times it writes first, so a still split
 * across two writes would lose the first half.
 */
export function visionChunks(
	file: { provider: string; fileId: string; durationSec?: number; faceModel?: string | null },
	rows: { faces?: WorkerFaceRow[]; appearance?: WorkerAppearanceRow[]; objects?: VisionIndexChunk["objects"]; text?: WorkerTextRow[] },
): VisionIndexChunk[] {
	const kinds = ["faces", "appearance", "objects", "text"] as const;
	const byTime = new Map<number, { faces: WorkerFaceRow[]; appearance: WorkerAppearanceRow[]; objects: NonNullable<VisionIndexChunk["objects"]>; text: WorkerTextRow[] }>();
	for (const kind of kinds) {
		for (const row of (rows[kind] ?? []) as TimedRow[]) {
			if (!row || typeof row.tSec !== "number" || !Number.isFinite(row.tSec)) continue;
			let at = byTime.get(row.tSec);
			if (!at) {
				at = { faces: [], appearance: [], objects: [], text: [] };
				byTime.set(row.tSec, at);
			}
			(at[kind] as TimedRow[]).push(row);
		}
	}
	const chunks: VisionIndexChunk[] = [];
	let current: VisionIndexChunk | null = null;
	let count = 0;
	for (const t of [...byTime.keys()].sort((a, b) => a - b)) {
		const at = byTime.get(t)!;
		if (!current || count >= ROWS_PER_CHUNK) {
			current = {
				provider: file.provider,
				fileId: file.fileId,
				...(file.durationSec ? { durationSec: file.durationSec } : {}),
				...(file.faceModel ? { faceModel: file.faceModel } : {}),
				faces: [],
				appearance: [],
				objects: [],
				text: [],
			};
			chunks.push(current);
			count = 0;
		}
		current.faces!.push(...at.faces);
		current.appearance!.push(...at.appearance);
		current.objects!.push(...at.objects);
		current.text!.push(...at.text);
		count += at.faces.length + at.appearance.length + at.objects.length + at.text.length;
	}
	return chunks;
}

/** A CLIP model a browser names (`Xenova/clip-vit-base-patch32#shared-input`) or the server does. */
export function isServerLookModel(model: string | null | undefined): boolean {
	const m = String(model ?? "").toLowerCase();
	return m === "clip_vit_b32" || m.includes("clip-vit-base-patch32");
}

/**
 * The server's look-alike windows built from a browser's CLIP stills: each
 * window the unit mean of the stills inside it (the nearest still when none
 * falls inside), as a box makes it from the frames it reads there.
 */
export function lookWindowsFromStills(
	look: { dim: number; times: number[]; embeddings: number[] },
	/** The server's windows for the file (segmentWindows, lib/source/vision/segments.ts). */
	windows: ReadonlyArray<{ t0: number; t1: number }>,
): Array<{ t0: number; t1: number; embedding: number[] }> {
	const { dim, times, embeddings } = look;
	if (!dim || !times.length || embeddings.length < times.length * dim) return [];
	const out: Array<{ t0: number; t1: number; embedding: number[] }> = [];
	for (const w of windows) {
		let picks = times.map((t, i) => ({ t, i })).filter(({ t }) => t >= w.t0 && (t < w.t1 || (w.t1 === w.t0 && t === w.t0)));
		if (!picks.length) {
			const mid = (w.t0 + w.t1) / 2;
			let best = 0;
			for (let i = 1; i < times.length; i++) if (Math.abs(times[i] - mid) < Math.abs(times[best] - mid)) best = i;
			picks = [{ t: times[best], i: best }];
		}
		const block = new Float32Array(picks.length * dim);
		picks.forEach(({ i }, k) => block.set(embeddings.slice(i * dim, (i + 1) * dim), k * dim));
		out.push({ t0: w.t0, t1: w.t1, embedding: unitMean(block, dim, picks.length) });
	}
	return out;
}

