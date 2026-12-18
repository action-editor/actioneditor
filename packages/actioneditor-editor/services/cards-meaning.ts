/**
 * The "Make searchable by meaning" button's work. For a file on This
 * computer everything stays in the browser (./local-card-meaning.ts). For a
 * file in an account: ask the server which cards lack a vector, make the vectors in
 * this browser (./browser-text-embed, snowflake-arctic-embed-m-v2.0), send them
 * back, and ask again until none are left. The server makes no vector and
 * nothing starts this but the button. Each batch is saved as it lands, so
 * Stop keeps what was made and a second press picks up where it stopped.
 */

export interface MeaningFile {
	provider: string;
	fileId: string;
	sourceId?: string;
}

export interface MeaningState {
	/** Whether meaning search is on at this site. */
	on: boolean;
	/** Cards of the file with words, and how many have no current vector. */
	cards: number;
	waiting: number;
}

export interface MeaningRunResult {
	stored: number;
	waiting: number;
	stopped: boolean;
}

interface Ask extends MeaningState {
	model: string | null;
	texts: Array<{ id: string; text: string; textHash: string }>;
}

const query = (file: MeaningFile) => {
	const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
	if (file.sourceId) q.set("sourceId", file.sourceId);
	return q;
};

async function ask(file: MeaningFile, signal?: AbortSignal): Promise<Ask> {
	const res = await fetch(`/api/cards/vectors?${query(file)}`, { credentials: "same-origin", signal });
	const body = (await res.json().catch(() => null)) as (Partial<Ask> & { error?: string }) | null;
	if (!res.ok) throw new Error(body?.error || "Couldn't read the cards");
	return {
		on: body?.on === true,
		model: typeof body?.model === "string" ? body.model : null,
		texts: Array.isArray(body?.texts) ? body.texts : [],
		cards: Number(body?.cards) || 0,
		waiting: Number(body?.waiting) || 0,
	};
}

const LOCAL = "Local";

/** How many of a file's cards still lack a meaning vector. A file on this computer is answered here (./local-card-meaning.ts). */
export async function readMeaningState(file: MeaningFile, signal?: AbortSignal): Promise<MeaningState> {
	if (file.provider === LOCAL) return (await import("./local-card-meaning")).localMeaningState(file.fileId);
	const { on, cards, waiting } = await ask(file, signal);
	return { on, cards, waiting };
}

/** 768 float32 numbers as base64, little-endian (every browser this runs in is). */
function packVector(vectors: Float32Array, index: number, dim: number): string {
	const bytes = new Uint8Array(vectors.buffer, vectors.byteOffset + index * dim * 4, dim * 4);
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

/**
 * Make and save the vectors a file's cards lack. Throws when the model
 * cannot load here or the server refuses; a stop returns what was saved.
 */
export async function makeFileMeaning(
	file: MeaningFile,
	opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<MeaningRunResult> {
	const { signal } = opts;
	// A file on this computer: made and kept here, nothing sent.
	if (file.provider === LOCAL) return (await import("./local-card-meaning")).makeLocalMeaning(file.fileId, opts);
	let stored = 0;
	let waiting = 0;
	let total = 0;
	// A batch the server keeps none of (its cards changed under us) is asked for once more, then left.
	let empty = 0;
	for (;;) {
		if (signal?.aborted) return { stored, waiting, stopped: true };
		const next = await ask(file, signal);
		waiting = next.waiting;
		total = Math.max(total, stored + next.waiting);
		opts.onProgress?.(stored, total);
		if (!next.on || !next.model || next.texts.length === 0) return { stored, waiting, stopped: false };
		const { embedTexts } = await import("./browser-text-embed/client");
		let made: Awaited<ReturnType<typeof embedTexts>>;
		try {
			made = await embedTexts(
				next.texts.map((t) => t.text),
				{ kind: "passage", signal },
			);
		} catch (err) {
			if (signal?.aborted) return { stored, waiting, stopped: true };
			throw err;
		}
		if (made.model !== next.model) throw new Error("This page is out of date. Reload it and try again.");
		const res = await fetch("/api/cards/vectors", {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				provider: file.provider,
				fileId: file.fileId,
				...(file.sourceId ? { sourceId: file.sourceId } : {}),
				model: made.model,
				vectors: next.texts.map((t, i) => ({ id: t.id, textHash: t.textHash, vector: packVector(made.vectors, i, made.dim) })),
			}),
			signal,
		});
		const saved = (await res.json().catch(() => null)) as { stored?: number; waiting?: number; error?: string } | null;
		if (!res.ok) throw new Error(saved?.error || "Couldn't save the vectors");
		const kept = Number(saved?.stored) || 0;
		stored += kept;
		waiting = Number(saved?.waiting) || 0;
		opts.onProgress?.(stored, Math.max(total, stored + waiting));
		if (waiting === 0) return { stored, waiting, stopped: false };
		empty = kept === 0 ? empty + 1 : 0;
		if (empty >= 2) return { stored, waiting, stopped: false };
	}
}
