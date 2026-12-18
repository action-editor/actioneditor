/**
 * The nudity check in the tab: Marqo/nsfw-image-detection-384 from ICIJ's
 * ONNX conversion (both Apache-2.0), the same unmodified file the boxes run
 * (workers/ai-image-video/src/nudenet.mjs), from the model mirror bucket into Cache
 * Storage, on ORT-web's wasm backend (the box runs it on CPU too). One resized
 * RGBA frame in (short side 384), the policy verdict out; the crops, the
 * normalisation and the policy are the shared code in lib/vision/nudenet-policy.ts,
 * so a tab and a box agree on every image.
 */

import {
	mapNsfwScore,
	NSFW_MODEL,
	NUDENET_SIDE,
	type NudenetVerdict,
	nsfwCropOffsets,
	nsfwProbability,
	nudenetInputTensor,
} from "@/lib/vision/nudenet-policy";
import {
	configureOrtAsyncify,
	type OrtWebGpuModule,
} from "../browser-ai/ort-asyncify";

export type NudenetWorkerRequest =
	| { type: "load"; id: string; url: string }
	| {
			type: "detect";
			id: string;
			data: ArrayBuffer;
			width: number;
			height: number;
			strict: boolean;
	  }
	| { type: "unload"; id: string };

export type NudenetWorkerResponse =
	| { type: "progress"; id: string; loaded: number; total: number }
	| { type: "loaded"; id: string; bytes: number }
	| { type: "verdict"; id: string; verdict: NudenetVerdict }
	| { type: "unloaded"; id: string }
	| { type: "error"; id: string; message: string };

type Tensor = { data: ArrayLike<number>; dims: readonly number[] };
interface Session {
	readonly inputNames: readonly string[];
	readonly outputNames: readonly string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>>;
	release?(): Promise<void>;
}

const CACHE_NAME = "openreel-browser-ai-v1-nudenet";

let ort: OrtWebGpuModule | null = null;
let session: Session | null = null;
let loadedBytes = 0;

function post(msg: NudenetWorkerResponse): void {
	(
		self as unknown as { postMessage(m: NudenetWorkerResponse): void }
	).postMessage(msg);
}

async function loadOrt(): Promise<OrtWebGpuModule> {
	if (ort) return ort;
	const mod = await import("onnxruntime-web/webgpu");
	configureOrtAsyncify(mod, self.location.origin);
	ort = mod;
	return mod;
}

async function fetchWeights(id: string, url: string): Promise<ArrayBuffer> {
	let cache: Cache | null = null;
	try {
		cache =
			typeof caches === "undefined" ? null : await caches.open(CACHE_NAME);
	} catch {
		cache = null;
	}
	const hit = await cache?.match(url).catch(() => undefined);
	if (hit) {
		const buf = await hit.arrayBuffer();
		post({
			type: "progress",
			id,
			loaded: buf.byteLength,
			total: buf.byteLength,
		});
		return buf;
	}
	const res = await fetch(url);
	if (!res.ok)
		throw new Error(`HTTP ${res.status} downloading the nudity check model`);
	const total =
		Number(res.headers.get("content-length") || 0) || NSFW_MODEL.bytes;
	const reader = res.body?.getReader();
	const chunks: Uint8Array[] = [];
	let received = 0;
	if (reader) {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				chunks.push(value);
				received += value.byteLength;
				post({
					type: "progress",
					id,
					loaded: received,
					total: Math.max(total, received),
				});
			}
		}
	} else {
		const buf = new Uint8Array(await res.arrayBuffer());
		chunks.push(buf);
		received = buf.byteLength;
	}
	const blob = new Blob(chunks as BlobPart[]);
	// The GitHub release URL serves a login page; a mirror that did the same
	// would be a tiny file, and must not be cached as the model.
	if (blob.size < 20_000_000)
		throw new Error("The nudity check model download was not a model file");
	if (cache) {
		try {
			await cache.put(
				url,
				new Response(blob, {
					headers: { "content-type": "application/octet-stream" },
				}),
			);
		} catch {
			/* quota: run from memory this time */
		}
	}
	return blob.arrayBuffer();
}

async function load(id: string, url: string): Promise<void> {
	if (session) {
		post({ type: "loaded", id, bytes: loadedBytes });
		return;
	}
	const mod = await loadOrt();
	const bytes = await fetchWeights(id, url);
	session = (await mod.InferenceSession.create(new Uint8Array(bytes), {
		executionProviders: ["wasm"],
	})) as unknown as Session;
	loadedBytes = bytes.byteLength;
	post({ type: "loaded", id, bytes: loadedBytes });
}

async function detect(
	id: string,
	data: ArrayBuffer,
	width: number,
	height: number,
	strict: boolean,
): Promise<void> {
	if (!session || !ort) throw new Error("The nudity check model is not loaded");
	const rgba = new Uint8ClampedArray(data);
	if (
		Math.min(width, height) !== NUDENET_SIDE ||
		rgba.length !== width * height * 4
	) {
		throw new Error(
			`The nudity check needs an RGBA frame with a ${NUDENET_SIDE}-pixel short side`,
		);
	}
	let score = 0;
	for (const offset of nsfwCropOffsets(width, height)) {
		const input = new ort.Tensor(
			"float32",
			nudenetInputTensor(rgba, width, height, 4, offset),
			[1, 3, NUDENET_SIDE, NUDENET_SIDE],
		);
		const out = await session.run({ [session.inputNames[0]]: input });
		score = Math.max(score, nsfwProbability(out[session.outputNames[0]].data));
	}
	post({ type: "verdict", id, verdict: mapNsfwScore(score, { strict }) });
}

async function unload(id: string): Promise<void> {
	const s = session;
	session = null;
	loadedBytes = 0;
	if (s?.release) await s.release().catch(() => {});
	post({ type: "unloaded", id });
}

self.onmessage = async (ev: MessageEvent<NudenetWorkerRequest>) => {
	const msg = ev.data;
	try {
		if (msg.type === "load") await load(msg.id, msg.url);
		else if (msg.type === "detect")
			await detect(msg.id, msg.data, msg.width, msg.height, msg.strict);
		else if (msg.type === "unload") await unload(msg.id);
	} catch (e) {
		post({
			type: "error",
			id: msg.id,
			message: e instanceof Error ? e.message : String(e),
		});
	}
};
