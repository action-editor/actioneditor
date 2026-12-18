/**
 * The nudity check (Marqo/nsfw-image-detection-384, ICIJ's ONNX) in the tab, under the `nudenet` family so the budget counts it.
 * It checks frames for render QC and the media compare. The tab makes no
 * pictures of its own since SD-Turbo was removed (2026-11-21); AI pictures are
 * checked on the box that draws them.
 */

import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import { NSFW_MODEL, type NudenetLevel, type NudenetVerdict, nsfwResizeSize } from "@/lib/vision/nudenet-policy";
import type { NudenetWorkerRequest, NudenetWorkerResponse } from "./nudenet.worker";

/** Where the weights live: the model mirror bucket, in the Hugging Face layout (the box reads the same key). */
export const NUDENET_MIRROR_PATH = `models/${NSFW_MODEL.repo}/resolve/${NSFW_MODEL.revision}/${NSFW_MODEL.hfPath}`;
export const NUDENET_WEIGHT_BYTES = NSFW_MODEL.bytes;

export function nudenetWeightsUrl(): string | null {
	const base = (process.env.PUBLIC_SUPABASE_URL || "").trim().replace(/\/$/, "");
	return base ? `${base}/storage/v1/object/public/${NUDENET_MIRROR_PATH}` : null;
}

let worker: Worker | null = null;
let loaded = false;
let loading: Promise<void> | null = null;
let seq = 0;
const pending = new Map<
	string,
	{ resolve: (msg: NudenetWorkerResponse) => void; reject: (e: Error) => void; onProgress?: (p: LoadProgress) => void }
>();

function getWorker(): Worker {
	if (worker) return worker;
	worker = new Worker(new URL("./nudenet.worker.ts", import.meta.url), { type: "module" });
	worker.onmessage = (ev: MessageEvent<NudenetWorkerResponse>) => {
		const msg = ev.data;
		const p = pending.get(msg.id);
		if (!p) return;
		if (msg.type === "progress") {
			p.onProgress?.({ loaded: msg.loaded, total: msg.total, message: "Loading the nudity check…" });
			return;
		}
		pending.delete(msg.id);
		if (msg.type === "error") p.reject(new Error(msg.message));
		else p.resolve(msg);
	};
	worker.onerror = (e) => {
		const err = new Error(e.message || "The nudity check worker failed");
		for (const p of pending.values()) p.reject(err);
		pending.clear();
	};
	return worker;
}

function request(msg: NudenetWorkerRequest, opts: { onProgress?: (p: LoadProgress) => void; transfer?: Transferable[] } = {}): Promise<NudenetWorkerResponse> {
	return new Promise((resolve, reject) => {
		pending.set(msg.id, { resolve, reject, onProgress: opts.onProgress });
		getWorker().postMessage(msg, opts.transfer ?? []);
	});
}

function nextId(): string {
	seq += 1;
	return `nn-${seq}`;
}

/** Load the model (a ~22 MB download once, then Cache Storage). */
export async function loadNudenet(opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {}): Promise<void> {
	if (loaded) return;
	if (loading) return loading;
	const url = nudenetWeightsUrl();
	if (!url) throw new Error("The nudity check model has no download address on this deployment");
	loading = (async () => {
		if (opts.signal?.aborted) throw new Error("Aborted");
		await request({ type: "load", id: nextId(), url }, { onProgress: opts.onProgress });
		loaded = true;
	})().finally(() => {
		loading = null;
	});
	return loading;
}

export async function unloadNudenet(): Promise<void> {
	if (!worker) return;
	try {
		await request({ type: "unload", id: nextId() });
	} catch {
		/* the worker is going away regardless */
	}
	worker.terminate();
	worker = null;
	loaded = false;
	pending.clear();
}

export function isNudenetLoaded(): boolean {
	return loaded;
}

/** The model's frame: the image resized so its short side is 384 (long side capped, lib/vision/nudenet-policy.ts), RGBA. */
async function frameOf(image: Blob | ImageBitmap): Promise<{ data: ArrayBuffer; width: number; height: number }> {
	const bmp = image instanceof Blob ? await createImageBitmap(image) : image;
	try {
		const { width, height } = nsfwResizeSize(bmp.width, bmp.height);
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Could not draw the image for the nudity check");
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(bmp, 0, 0, width, height);
		const data = ctx.getImageData(0, 0, width, height).data;
		return { data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), width, height };
	} finally {
		if (image instanceof Blob) bmp.close();
	}
}

export interface DetectInTabOptions {
	level?: NudenetLevel;
	signal?: AbortSignal;
	onProgress?: (p: LoadProgress) => void;
}

/**
 * Check one image on this device. Holds a `nudenet` lease for the run; the
 * manager frees the model later under its own policy. Level `off` is the
 * caller's to honour before calling: this always runs the model.
 */
export async function detectNudenetInTab(image: Blob | ImageBitmap, opts: DetectInTabOptions = {}): Promise<NudenetVerdict> {
	// A box's /worker page has no BrowserAiBoot, so the family has to be
	// registered here or the manager leases it without loading the model
	// ("The nudity check model is not loaded").
	const [{ acquire }, { registerDefaultFamilies }] = await Promise.all([
		import("@/lib/browser-ai/model-manager"),
		import("@/lib/browser-ai/families"),
	]);
	await registerDefaultFamilies();
	const lease = await acquire("nudenet", {
		reason: "nudity check",
		priority: "background",
		signal: opts.signal,
		onProgress: opts.onProgress,
	});
	try {
		// The frame is drawn here. When another tab of this browser holds the
		// model, the lease above is on that copy and only the model's run goes
		// there (lib/browser-ai/shared-models/).
		const frame = await frameOf(image);
		const strict = opts.level === "strict";
		const { runShared } = await import("@/lib/browser-ai/shared-models/run");
		return await runShared({
			family: "nudenet",
			variant: null,
			task: "detect",
			payload: { ...frame, strict },
			local: () => detectFrameLocal(acquire, frame, strict, opts),
			signal: opts.signal,
			priority: "background",
			reason: "nudity check",
			onProgress: (p) => opts.onProgress?.(p as LoadProgress),
			transfer: [frame.data],
		});
	} finally {
		lease.release();
	}
}

async function detectFrameLocal(
	acquire: typeof import("@/lib/browser-ai/model-manager").acquire,
	frame: { data: ArrayBuffer; width: number; height: number },
	strict: boolean,
	opts: { signal?: AbortSignal; onProgress?: (p: LoadProgress) => void },
): Promise<NudenetVerdict> {
	const lease = await acquire("nudenet", {
		reason: "nudity check",
		priority: "background",
		sharedLocalOnly: true,
		signal: opts.signal,
		onProgress: opts.onProgress,
	});
	try {
		const res = await request({ type: "detect", id: nextId(), ...frame, strict }, { transfer: [frame.data] });
		if (res.type !== "verdict") throw new Error("The nudity check returned nothing");
		return res.verdict;
	} finally {
		lease.release();
	}
}

// The holder's half: another tab's frame, checked with this tab's copy.
registerSharedTask("nudenet", "detect", async (payload, ctx) => {
	const p = payload as { data: ArrayBuffer; width: number; height: number; strict: boolean };
	const { acquire } = await import("@/lib/browser-ai/model-manager");
	return detectFrameLocal(acquire, { data: p.data, width: p.width, height: p.height }, p.strict, { signal: ctx.signal, onProgress: (prog) => ctx.progress(prog) });
});

if (typeof globalThis !== "undefined") {
	(globalThis as unknown as { __ecNudenetLoaded?: () => boolean }).__ecNudenetLoaded = () => loaded;
}
