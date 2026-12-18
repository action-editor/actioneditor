/**
 * CLIP in this tab, for the local vision index: stills become vectors while a
 * file is indexed, a query becomes one at search time, and the closest
 * stills are the moments that look like the words. ViT-B/32 int8 is about
 * 150 MB on first use and is cached by the browser after that. Nothing here
 * talks to a server; the weights come from the model hub like the other
 * families' do.
 */

import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import type { ClipWorkerRequest, ClipWorkerResponse } from "./clip.worker";

/** The hub id; the size table's `clip` entry covers it. */
export const CLIP_MODEL = "Xenova/clip-vit-base-patch32";
/**
 * The name kept with a local file's still vectors. It names the input recipe
 * as well as the model: stills embedded before 2026-11-14 went through the
 * library's own resize and sit about 0.97 from the same still today, so one
 * file's stills are only compared with another's under the same name
 * (local-vision.ts). A typed search reads both: the text side did not change.
 */
export const CLIP_INDEX_NAME = `${CLIP_MODEL}#shared-input`;

type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;

let worker: Worker | null = null;
let loaded = false;
let loadedDim = 0;
let nextId = 1;
const pending = new Map<
	string,
	{ resolve: (v: ClipWorkerResponse) => void; reject: (e: Error) => void; onProgress?: (p: LoadProgress) => void }
>();

function getWorker(): Worker {
	if (!worker) {
		worker = new Worker(new URL("./clip.worker.ts", import.meta.url), { type: "module" });
		worker.addEventListener("message", (ev: MessageEvent<ClipWorkerResponse>) => {
			const m = ev.data;
			const p = pending.get(m.id);
			if (!p) return;
			if (m.type === "progress") {
				p.onProgress?.({ loaded: m.loaded, total: m.total, message: m.file });
				return;
			}
			pending.delete(m.id);
			if (m.type === "error") p.reject(new Error(m.message));
			else p.resolve(m);
		});
		worker.addEventListener("error", (e) => {
			const err = new Error(e.message || "The CLIP worker crashed");
			for (const [, p] of pending) p.reject(err);
			pending.clear();
			worker = null;
			loaded = false;
		});
	}
	return worker;
}

function request(
	msg: WithoutId<ClipWorkerRequest>,
	opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal; transfer?: Transferable[] } = {},
): Promise<ClipWorkerResponse> {
	const id = `c${nextId++}`;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject, onProgress: opts.onProgress });
		opts.signal?.addEventListener(
			"abort",
			() => {
				if (pending.delete(id)) reject(new Error("Stopped"));
			},
			{ once: true },
		);
		getWorker().postMessage({ ...msg, id } as ClipWorkerRequest, opts.transfer ?? []);
	});
}

/** Download (once) and load both towers. Per-file bytes reach the ledger through `onProgress`. */
export async function loadClipModel(opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {}): Promise<void> {
	if (loaded) return;
	const files = new Map<string, { loaded: number; total: number }>();
	const res = await request(
		{ type: "load", model: CLIP_MODEL },
		{
			signal: opts.signal,
			onProgress: (p) => {
				const key = p.message ?? "model";
				const cur = files.get(key) ?? { loaded: 0, total: 0 };
				if (typeof p.total === "number" && p.total > 0) cur.total = p.total;
				if (typeof p.loaded === "number") cur.loaded = p.loaded;
				files.set(key, cur);
				let done = 0;
				let total = 0;
				for (const f of files.values()) {
					done += f.loaded;
					total += f.total;
				}
				opts.onProgress?.({ loaded: done, total: total > 0 ? total : undefined, message: p.message });
			},
		},
	);
	if (res.type !== "loaded") throw new Error("Unexpected worker reply");
	loaded = true;
	loadedDim = res.dim;
}

export async function unloadClip(): Promise<void> {
	if (!worker) return;
	try {
		await request({ type: "unload" });
	} finally {
		loaded = false;
		loadedDim = 0;
		worker.terminate();
		worker = null;
		pending.clear();
	}
}

export function clipLoaded(): boolean {
	return loaded;
}

// The family adapter's `isLoaded` is synchronous and must not import this
// module eagerly, so it reads the state through this hook.
if (typeof globalThis !== "undefined") {
	(globalThis as unknown as { __ecClipLoaded?: () => boolean }).__ecClipLoaded = clipLoaded;
}

type FramePayload = { width: number; height: number; data: ArrayBuffer };

/**
 * CLIP is about 150 MB the first time: asked in the tab the work started in,
 * before anything is fetched, and not again once it is here
 * (download-consent.ts). Every lease of the `clip` family comes after this:
 * the family's own load asks nobody and refuses a download nobody agreed to.
 */
export async function askClipDownload(signal?: AbortSignal): Promise<void> {
	if (loaded) return;
	const [{ checkDownload }, { CLIP_PURPOSE, clipDownloadTarget }] = await Promise.all([
		import("@/lib/browser-ai/download-consent"),
		import("@/lib/browser-ai/model-downloads"),
	]);
	await checkDownload(clipDownloadTarget(), { mode: "ask", purpose: CLIP_PURPOSE, signal });
}

/**
 * Hold the family while the worker runs, loading it here only when no tab of
 * this browser holds it (the manager's `sharedLocalOnly`); when one does,
 * the call is answered there (runShared) and this realm loads nothing.
 */
async function withLocalClip<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const { acquire } = await import("@/lib/browser-ai/model-manager");
	const lease = await acquire("clip", { reason: "CLIP vectors", priority: "background", sharedLocalOnly: true, signal });
	try {
		return await fn();
	} finally {
		lease.release();
	}
}

async function embedTextLocal(text: string, signal?: AbortSignal): Promise<Float32Array> {
	return withLocalClip(async () => {
		const res = await request({ type: "embedText", text }, { signal });
		if (res.type !== "embedding") throw new Error("Unexpected worker reply");
		return new Float32Array(res.vectors);
	}, signal);
}

async function embedFramesLocal(frames: FramePayload[], signal?: AbortSignal): Promise<{ dim: number; vectors: Float32Array }> {
	return withLocalClip(async () => {
		const res = await request({ type: "embedImages", frames }, { signal, transfer: frames.map((f) => f.data) });
		if (res.type !== "embedding") throw new Error("Unexpected worker reply");
		return { dim: res.dim, vectors: new Float32Array(res.vectors) };
	}, signal);
}

// The holder's half of one copy per browser (lib/browser-ai/shared-models/).
registerSharedTask("clip", "embedText", (payload, ctx) => embedTextLocal((payload as { text: string }).text, ctx.signal));
registerSharedTask("clip", "embedImages", (payload, ctx) =>
	embedFramesLocal((payload as { frames: FramePayload[] }).frames, ctx.signal),
);

/** A unit-length vector for the words. */
export async function embedText(text: string, opts: { signal?: AbortSignal } = {}): Promise<Float32Array> {
	// Asked here, in the tab the work started in; the tab holding CLIP only checks.
	await askClipDownload(opts.signal);
	const { runShared } = await import("@/lib/browser-ai/shared-models/run");
	return runShared({
		family: "clip",
		variant: null,
		task: "embedText",
		payload: { text },
		local: () => embedTextLocal(text, opts.signal),
		signal: opts.signal,
		priority: "interactive",
		reason: "CLIP text vector",
	});
}

/** One unit-length vector per frame, laid end to end (`dim` floats each). The frames' buffers are handed over. */
export async function embedImages(
	frames: ImageData[],
	opts: { signal?: AbortSignal } = {},
): Promise<{ dim: number; vectors: Float32Array }> {
	if (!frames.length) return { dim: loadedDim, vectors: new Float32Array(0) };
	// Asked here, in the tab the work started in; the tab holding CLIP only checks.
	await askClipDownload(opts.signal);
	const payload = frames.map((f) => ({ width: f.width, height: f.height, data: f.data.buffer as ArrayBuffer }));
	const { runShared } = await import("@/lib/browser-ai/shared-models/run");
	return runShared({
		family: "clip",
		variant: null,
		task: "embedImages",
		payload: { frames: payload },
		local: () => embedFramesLocal(payload, opts.signal),
		signal: opts.signal,
		priority: "background",
		reason: "CLIP still vectors",
		transfer: payload.map((f) => f.data),
	});
}
