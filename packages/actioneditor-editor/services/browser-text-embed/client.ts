/**
 * Card meaning vectors in this tab (snowflake-arctic-embed-m-v2.0, 8-bit): a card's ready text
 * becomes 768 numbers, a typed search becomes 768 more, and the closest
 * cards are the ones that mean what the words mean, in any of the model's
 * languages. Every machine of a person's makes the same numbers
 * (lib/text-embed/shared/multilingual.ts). About 313 MB on first use, kept in
 * Cache Storage after that; about 340 MB of memory while loaded, and up to
 * 0.8 GB until garbage collection takes back the load's copies of the file.
 *
 * The browser AI manager holds it as the `text-embed` family
 * (lib/browser-ai/families/text-embed.ts); callers lease it there, as
 * cards.ts does for a card job and a tab's meaning query. Word search stays
 * beside it whatever it is wired to.
 */

import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import { sharedBridge } from "@/lib/browser-ai/shared-models/bridge";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import { runShared } from "@/lib/browser-ai/shared-models/run";
import {
	MEANING_DIM as TEXT_EMBED_DIM,
	MEANING_FILES as TEXT_EMBED_FILES,
	MEANING_NAME as TEXT_EMBED_NAME,
	type MeaningKind as TextEmbedKind,
} from "@/lib/text-embed/shared/multilingual";
import type { TextEmbedWorkerRequest, TextEmbedWorkerResponse } from "./text-embed.worker";

export { TEXT_EMBED_DIM, TEXT_EMBED_NAME };

type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;

let worker: Worker | null = null;
let loaded = false;
let nextId = 1;
const pending = new Map<
	string,
	{ resolve: (v: TextEmbedWorkerResponse) => void; reject: (e: Error) => void; onProgress?: (file: string, loaded: number) => void }
>();

/** Bytes a first load downloads (the weights and the vocabulary). */
export function textEmbedDownloadBytes(): number {
	return TEXT_EMBED_FILES.model.bytes + TEXT_EMBED_FILES.tokenizer.bytes;
}

function getWorker(): Worker {
	if (!worker) {
		worker = new Worker(new URL("./text-embed.worker.ts", import.meta.url), { type: "module" });
		worker.addEventListener("message", (ev: MessageEvent<TextEmbedWorkerResponse>) => {
			const m = ev.data;
			const p = pending.get(m.id);
			if (!p) return;
			if (m.type === "progress") {
				p.onProgress?.(m.file, m.loaded);
				return;
			}
			pending.delete(m.id);
			if (m.type === "error") p.reject(new Error(m.message));
			else p.resolve(m);
		});
		worker.addEventListener("error", (e) => {
			const err = new Error(e.message || "The text model's worker crashed");
			for (const [, p] of pending) p.reject(err);
			pending.clear();
			worker = null;
			loaded = false;
		});
	}
	return worker;
}

function request(
	msg: WithoutId<TextEmbedWorkerRequest>,
	opts: { onProgress?: (file: string, loaded: number) => void; signal?: AbortSignal } = {},
): Promise<TextEmbedWorkerResponse> {
	const id = `t${nextId++}`;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject, onProgress: opts.onProgress });
		opts.signal?.addEventListener(
			"abort",
			() => {
				if (pending.delete(id)) reject(new Error("Stopped"));
			},
			{ once: true },
		);
		getWorker().postMessage({ ...msg, id } as TextEmbedWorkerRequest);
	});
}

/**
 * Download (once) and load the model. `base` is a mirror laid out as the hub
 * (`<base>/<repo>/resolve/<revision>/<path>`); the hub when left out.
 */
export async function loadTextEmbedModel(
	opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal; base?: string } = {},
): Promise<void> {
	if (loaded) return;
	const total = textEmbedDownloadBytes();
	const files = new Map<string, number>();
	const res = await request(
		{ type: "load", base: opts.base },
		{
			signal: opts.signal,
			onProgress: (file, n) => {
				files.set(file, n);
				let done = 0;
				for (const v of files.values()) done += v;
				opts.onProgress?.({ loaded: done, total, message: file });
			},
		},
	);
	if (res.type !== "loaded") throw new Error("Unexpected worker reply");
	loaded = true;
}

export async function unloadTextEmbed(): Promise<void> {
	if (!worker) return;
	try {
		await request({ type: "unload" });
	} finally {
		loaded = false;
		worker?.terminate();
		worker = null;
		pending.clear();
	}
}

export function textEmbedLoaded(): boolean {
	return loaded;
}

// A family adapter's `isLoaded` is synchronous and must not import this
// module eagerly, so it can read the state through this hook (as CLIP's).
if (typeof globalThis !== "undefined") {
	(globalThis as unknown as { __ecTextEmbedLoaded?: () => boolean }).__ecTextEmbedLoaded = textEmbedLoaded;
}

/** A load's progress as a fraction, 0 to 1; null when it names neither bytes nor a fraction. */
export function loadFraction(p: LoadProgress | null | undefined): number | null {
	if (!p || typeof p !== "object") return null;
	const raw = typeof p.loaded === "number" && typeof p.total === "number" && p.total > 0 ? p.loaded / p.total : typeof p.pct === "number" ? p.pct : null;
	return raw === null || !Number.isFinite(raw) ? null : Math.min(1, Math.max(0, raw));
}

/**
 * One unit vector per text, laid end to end (`dim` numbers each). `kind` is
 * "passage" for card texts (the default), "query" for what a search types.
 */
export async function embedTexts(
	texts: string[],
	opts: { kind?: TextEmbedKind; signal?: AbortSignal; onModelProgress?: (fraction: number) => void } = {},
): Promise<{ model: string; dim: number; vectors: Float32Array }> {
	if (!texts.length) return { model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, vectors: new Float32Array(0) };
	const kind = opts.kind ?? "passage";
	// How far the model's load is, 0 to 1, for the line that waits on it.
	const report = opts.onModelProgress;
	const onLoad = report
		? (p: LoadProgress) => {
				const fraction = loadFraction(p);
				if (fraction !== null) report(fraction);
			}
		: undefined;
	// About 313 MB the first time: asked here, in the tab the work started in,
	// before the texts go to whichever tab holds the model (lib/browser-ai/download-consent.ts).
	if (!loaded && typeof window !== "undefined") {
		const [{ checkDownload }, { TEXT_EMBED_PURPOSE, textEmbedDownloadTarget }] = await Promise.all([
			import("@/lib/browser-ai/download-consent"),
			import("@/lib/browser-ai/model-downloads"),
		]);
		await checkDownload(textEmbedDownloadTarget(), { mode: "ask", purpose: TEXT_EMBED_PURPOSE, signal: opts.signal });
	}
	return runShared({
		family: "text-embed",
		variant: null,
		task: "embed",
		payload: { texts, kind },
		local: () => embedTextsLocal(texts, kind, opts.signal, onLoad),
		signal: opts.signal,
		// The tab (or the shared worker) that holds the model reports its load the same way.
		onProgress: onLoad ? (data) => onLoad(data as LoadProgress) : undefined,
		priority: kind === "query" ? "interactive" : "background",
		reason: "meaning vectors",
	});
}

/**
 * The worker, with the family held: loaded here only when no tab of this
 * browser holds it; when one does, runShared asks that tab instead. Without
 * the manager in this realm (it is reached through the bridge, so this
 * bundle stays free of it) the caller's own lease covers the call, as before.
 */
async function embedTextsLocal(
	texts: string[],
	kind: TextEmbedKind,
	signal?: AbortSignal,
	onLoad?: (p: LoadProgress) => void,
): Promise<{ model: string; dim: number; vectors: Float32Array }> {
	const lease = await sharedBridge()?.acquire("text-embed", {
		reason: "meaning vectors",
		priority: "background",
		sharedLocalOnly: true,
		signal,
		onProgress: onLoad,
	});
	try {
		const res = await request({ type: "embed", texts, kind }, { signal });
		if (res.type !== "embedding") throw new Error("Unexpected worker reply");
		return { model: res.model, dim: res.dim, vectors: new Float32Array(res.vectors) };
	} finally {
		lease?.release();
	}
}

// The holder's half of one copy per browser (lib/browser-ai/shared-models/).
registerSharedTask("text-embed", "embed", (payload, ctx) => {
	const p = payload as { texts: string[]; kind: TextEmbedKind };
	return embedTextsLocal(p.texts, p.kind, ctx.signal);
});

/** A search's words as one unit vector, the model's "query: " in front. */
export async function embedQuery(text: string, opts: { signal?: AbortSignal } = {}): Promise<Float32Array> {
	const { vectors } = await embedTexts([text], { kind: "query", signal: opts.signal });
	return vectors;
}
