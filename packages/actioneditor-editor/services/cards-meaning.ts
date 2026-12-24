/**
 * The "Make searchable by meaning" button's work. For a file on This
 * computer everything stays in the browser (./local-card-meaning.ts). For a
 * file in an account: ask the server which cards lack a vector, make the vectors in
 * this browser (./browser-text-embed, snowflake-arctic-embed-m-v2.0), send them
 * back, and ask again until none are left. The server makes no vector and
 * nothing starts this but the button. Each batch is saved as it lands, so
 * Stop keeps what was made and a second press picks up where it stopped.
 *
 * On an install with no search store the server answers `keep: "browser"`:
 * the vectors are made the same way and stay in this browser
 * (./account-card-meaning.ts), where a search reads them.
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
	/** How many cards that was: a spoken card keeps two vectors (lib/cards/meaning.ts) and is one card to the person. */
	cards?: number;
	waiting: number;
	stopped: boolean;
	/** Set when the vectors were kept in this browser and not on the site (an account's file on an install with no search store). */
	kept?: "browser";
	/** The folder of the person's own a copy of browser-kept vectors was saved to, by its label. */
	copiedTo?: string;
	/** The person's searches do not list this file under either of its addresses: the vectors are saved, and a search of theirs will not find them. */
	notInSearch?: boolean;
}

interface Ask extends MeaningState {
	model: string | null;
	texts: Array<{ id: string; text: string; textHash: string }>;
	/** Set on an install with no search store: the vectors are kept in this browser under this owner name (./account-card-meaning.ts). */
	browserOwner: string | null;
	/** The address the person's searches read the file under, when it is the file's other one (lib/cards/search-address.ts). */
	address: MeaningFile | null;
	/** False: their searches list the file under neither address. */
	inSearch: boolean | null;
	/** Someone else already made this file searchable: a press copies their records, and nothing is made again. */
	copy: boolean;
}

/** The address the server worked at, when it names one. */
function addressOf(raw: unknown): MeaningFile | null {
	const a = (raw ?? {}) as { provider?: unknown; fileId?: unknown };
	return typeof a.provider === "string" && a.provider && typeof a.fileId === "string" && a.fileId ? { provider: a.provider, fileId: a.fileId } : null;
}

const query = (file: MeaningFile) => {
	const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
	if (file.sourceId) q.set("sourceId", file.sourceId);
	return q;
};

type AskBody = (Partial<Omit<Ask, "address">> & { error?: string; keep?: string; owner?: string; address?: unknown }) | null;

async function ask(file: MeaningFile, signal?: AbortSignal): Promise<Ask> {
	const res = await fetch(`/api/cards/vectors?${query(file)}`, { credentials: "same-origin", signal });
	const body = (await res.json().catch(() => null)) as AskBody;
	if (!res.ok) throw new Error(body?.error || "Couldn't read the cards");
	return readAsk(body);
}

/** The press on a file someone else made searchable: their records are copied for this person, and the answer is what is left to embed. */
async function join(file: MeaningFile, signal?: AbortSignal): Promise<Ask> {
	const res = await fetch("/api/cards/vectors", {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: file.provider, fileId: file.fileId, ...(file.sourceId ? { sourceId: file.sourceId } : {}), join: true }),
		signal,
	});
	const body = (await res.json().catch(() => null)) as AskBody;
	if (!res.ok) throw new Error(body?.error || "Couldn't copy the cards");
	return readAsk(body);
}

function readAsk(body: AskBody): Ask {
	return {
		on: body?.on === true,
		model: typeof body?.model === "string" ? body.model : null,
		texts: Array.isArray(body?.texts) ? body.texts : [],
		cards: Number(body?.cards) || 0,
		waiting: Number(body?.waiting) || 0,
		browserOwner: body?.keep === "browser" && typeof body.owner === "string" && body.owner ? body.owner : null,
		address: addressOf(body?.address),
		inSearch: typeof body?.inSearch === "boolean" ? body.inSearch : null,
		copy: body?.copy === true,
	};
}

const LOCAL = "Local";

/** How many of a file's cards still lack a meaning vector. A file on this computer is answered here (./local-card-meaning.ts). */
export async function readMeaningState(file: MeaningFile, signal?: AbortSignal): Promise<MeaningState> {
	if (file.provider === LOCAL) return (await import("./local-card-meaning")).localMeaningState(file.fileId);
	const first = await ask(file, signal);
	if (first.on && first.browserOwner) return (await import("./account-card-meaning")).accountMeaningState(first.browserOwner, first.address ?? file, signal);
	const { on, cards, waiting } = first;
	return { on, cards, waiting };
}

/** 768 float32 numbers as base64, little-endian (every browser this runs in is). */
function packVector(vectors: Float32Array, index: number, dim: number): string {
	const bytes = new Uint8Array(vectors.buffer, vectors.byteOffset + index * dim * 4, dim * 4);
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

/** The card a vector's id belongs to: a card's second vector is named after it. */
export const cardOfVectorId = (id: string): string => (id.endsWith("~own") ? id.slice(0, -4) : id);

/**
 * Make and save the vectors a file's cards lack. Throws when the model
 * cannot load here or the server refuses; a stop returns what was saved.
 */
export async function makeFileMeaning(
	file: MeaningFile,
	opts: {
		signal?: AbortSignal;
		onProgress?: (done: number, total: number) => void;
		/** How far the model's load is, 0 to 1 (a first download is about 313 MB): the wait before the first card. */
		onModelProgress?: (fraction: number) => void;
	} = {},
): Promise<MeaningRunResult> {
	const { signal } = opts;
	// A file on this computer: made and kept here, nothing sent.
	if (file.provider === LOCAL) return (await import("./local-card-meaning")).makeLocalMeaning(file.fileId, opts);
	let stored = 0;
	// The cards the stored vectors belong to: both of a card's vectors are one card on the screen.
	const made = new Set<string>();
	let copied = 0;
	let waiting = 0;
	let total = 0;
	// A batch the server keeps none of (its cards changed under us) is asked for once more, then left.
	let empty = 0;
	// Said with the result when the person's searches do not list the file: the screen then does not claim the cards can be found.
	let notInSearch = false;
	const out = (r: MeaningRunResult): MeaningRunResult => ({ ...r, cards: r.cards ?? Math.min(r.stored, made.size + copied), ...(notInSearch ? { notInSearch: true } : {}) });
	// A file someone else made searchable is copied once; what the copy lacks is then made as usual.
	let joined = false;
	for (;;) {
		if (signal?.aborted) return out({ stored, waiting, stopped: true });
		let next = await ask(file, signal);
		if (next.copy) {
			if (joined) return out({ stored, waiting: next.waiting, stopped: false });
			joined = true;
			total = Math.max(total, next.waiting);
			next = await join(file, signal);
			// The cards that came with their vector count as made searchable.
			stored += Math.max(0, next.cards - next.waiting);
			copied += Math.max(0, next.cards - next.waiting);
		}
		notInSearch = next.inSearch === false;
		// No search store on this site: made and kept in this browser, nothing sent back. Filed under the address the searches read.
		if (next.on && next.browserOwner) return out({ ...(await (await import("./account-card-meaning")).makeAccountMeaning(next.browserOwner, next.address ?? file, opts)), kept: "browser" });
		waiting = next.waiting;
		total = Math.max(total, stored + next.waiting);
		opts.onProgress?.(stored, total);
		if (!next.on || !next.model || next.texts.length === 0) return out({ stored, waiting, stopped: false });
		const { embedTexts } = await import("./browser-text-embed/client");
		let vectors: Awaited<ReturnType<typeof embedTexts>>;
		try {
			vectors = await embedTexts(
				next.texts.map((t) => t.text),
				{ kind: "passage", signal, onModelProgress: opts.onModelProgress },
			);
		} catch (err) {
			if (signal?.aborted) return out({ stored, waiting, stopped: true });
			throw err;
		}
		if (vectors.model !== next.model) throw new Error("This page is out of date. Reload it and try again.");
		const res = await fetch("/api/cards/vectors", {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				provider: file.provider,
				fileId: file.fileId,
				...(file.sourceId ? { sourceId: file.sourceId } : {}),
				model: vectors.model,
				vectors: next.texts.map((t, i) => ({ id: t.id, textHash: t.textHash, vector: packVector(vectors.vectors, i, vectors.dim) })),
			}),
			signal,
		});
		const saved = (await res.json().catch(() => null)) as { stored?: number; waiting?: number; error?: string } | null;
		if (!res.ok) throw new Error(saved?.error || "Couldn't save the vectors");
		const kept = Number(saved?.stored) || 0;
		stored += kept;
		if (kept > 0) for (const t of next.texts) made.add(cardOfVectorId(t.id));
		waiting = Number(saved?.waiting) || 0;
		opts.onProgress?.(stored, Math.max(total, stored + waiting));
		if (waiting === 0) return out({ stored, waiting, stopped: false });
		empty = kept === 0 ? empty + 1 : 0;
		if (empty >= 2) return out({ stored, waiting, stopped: false });
	}
}
