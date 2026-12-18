/**
 * Embedding helpers shared by persist/match (Next) and unit tests.
 * Face path requires a detector crop; appearance always writes a row.
 */

import { cosine } from "@/lib/linking/similarity";

export type VisionBox = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export const FACE_DIM = 512;
export const APPEARANCE_DIM = 384;
export const MIN_FACE_SCORE = 0.4;
export const MIN_APPEARANCE_SCORE = 0.55;
export const CLUSTER_FACE = 0.5;
export const CLUSTER_APPEARANCE = 0.62;

export function l2Normalize(values: number[]): number[] {
	let n = 0;
	for (const v of values) n += v * v;
	const d = Math.sqrt(n);
	if (d < 1e-12) return values.map(() => 0);
	return values.map((v) => v / d);
}

/** Cosine of two vectors; the one in lib/linking/similarity.ts. */
export const cosineSimilarity: (a: number[], b: number[]) => number = cosine;

export function meanVector(rows: number[][]): number[] {
	if (rows.length === 0) return [];
	const dim = rows[0].length;
	const acc = new Array(dim).fill(0);
	for (const row of rows) {
		for (let i = 0; i < dim; i++) acc[i] += row[i] ?? 0;
	}
	return l2Normalize(acc.map((v) => v / rows.length));
}

/**
 * Face embeddings are only stored when the detector returned a crop.
 * Full-frame 112×112 (the old compare shortcut) is rejected.
 */
export function faceRowAllowed(opts: {
	box: VisionBox | null | undefined;
	embedding: number[] | null | undefined;
	frameWidth: number;
	frameHeight: number;
}): boolean {
	const box = opts.box;
	const emb = opts.embedding;
	if (!box || !emb || emb.length !== FACE_DIM) return false;
	if (box.width < 8 || box.height < 8) return false;
	const cover =
		(box.width * box.height) / Math.max(1, opts.frameWidth * opts.frameHeight);
	// A "crop" that is essentially the whole frame is the forbidden shortcut.
	if (cover > 0.92) return false;
	return true;
}

/**
 * Appearance always writes. Crop order: largest COCO person → largest
 * non-background blob → full frame.
 */
export function appearanceCrop(
	opts: {
		personBox?: VisionBox | null;
		blobBox?: VisionBox | null;
		frameWidth: number;
		frameHeight: number;
	},
): VisionBox {
	if (opts.personBox && opts.personBox.width > 0 && opts.personBox.height > 0) {
		return opts.personBox;
	}
	if (opts.blobBox && opts.blobBox.width > 0 && opts.blobBox.height > 0) {
		return opts.blobBox;
	}
	return { x: 0, y: 0, width: opts.frameWidth, height: opts.frameHeight };
}

export function unionFindClusters(
	embeddings: number[][],
	threshold: number,
): number[] {
	const n = embeddings.length;
	const parent = Array.from({ length: n }, (_, i) => i);
	const find = (i: number): number => {
		while (parent[i] !== i) {
			parent[i] = parent[parent[i]];
			i = parent[i];
		}
		return i;
	};
	const unite = (a: number, b: number) => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent[rb] = ra;
	};
	for (let i = 0; i < n; i++) {
		for (let j = i + 1; j < n; j++) {
			if (cosineSimilarity(embeddings[i], embeddings[j]) >= threshold) {
				unite(i, j);
			}
		}
	}
	const remap = new Map<number, number>();
	const out = new Array(n);
	let next = 0;
	for (let i = 0; i < n; i++) {
		const r = find(i);
		if (!remap.has(r)) remap.set(r, next++);
		out[i] = remap.get(r)!;
	}
	return out;
}

export function formatVector(values: number[]): string {
	return `[${values.join(",")}]`;
}

export function parseVector(raw: unknown): number[] {
	if (Array.isArray(raw)) {
		return raw.map((n) => Number(n)).filter((n) => Number.isFinite(n));
	}
	if (typeof raw === "string") {
		const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
		if (!inner) return [];
		return inner.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
	}
	return [];
}
