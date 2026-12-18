/**
 * Chatterbox TTS Web Worker (Transformers.js v4).
 * Isolated from Kokoro's Transformers v3 bundle.
 *
 * Messages in:
 *   { type: "load", data?: { device? }, requestId? }
 *   { type: "encode_speaker", data: { id, audioData: ArrayBuffer }, requestId? }
 *   { type: "generate", data: { text, speakerId, exaggeration? }, requestId? }
 *   { type: "invalidate_speaker", data: { id } }
 *   { type: "check_webgpu", requestId? }
 *
 * Messages out: `${type}:complete` | `load:progress` | `error` (with requestId when provided)
 */
// Where the Chatterbox build of Transformers.js and its wasm are: the asset
// origin the page put on this worker's address (withAssetOrigin in
// lib/storage/asset-url.ts), or the app's own address when there is none.
const ORIGIN = (() => {
	const own = typeof self !== "undefined" && self.location?.origin ? self.location.origin : "";
	try {
		return new URL(import.meta.url).searchParams.get("assets") || own;
	} catch {
		return own;
	}
})();
const MODEL_ID = "onnx-community/chatterbox-ONNX";
const TRANSFORMERS_URL = `${ORIGIN}/lib/chatterbox/transformers.web.js`;
// Name both halves rather than handing ORT a directory. A directory prefix
// leaves it to pick the file, and the WebGPU bundle picks the asyncify pair —
// so a missing or differently-named file only surfaces at session init as
// "no available backend found", with the URL it guessed.
const WASM_PATHS = {
	mjs: `${ORIGIN}/lib/chatterbox/ort-wasm-simd-threaded.asyncify.mjs`,
	wasm: `${ORIGIN}/lib/chatterbox/ort-wasm-simd-threaded.asyncify.wasm`,
};
const SPEAKER_CACHE_MAX = 32;

let model = null;
let processor = null;
let transformers = null;
/** LRU-ish Map: speakerId → embeddings */
const speakerCache = new Map();
/** Serialize async handlers so load/encode/generate never interleave. */
let queue = Promise.resolve();

const DTYPE_CONFIGS = {
	wasm: {
		embed_tokens: "fp32",
		speech_encoder: "fp32",
		language_model: "q4",
		conditional_decoder: "fp32",
	},
	webgpu: {
		embed_tokens: "fp32",
		speech_encoder: "fp32",
		language_model: "q4f16",
		conditional_decoder: "fp32",
	},
	// WebGPU on an adapter without the `shader-f16` feature. Transformers.js only
	// guards the plain `fp16` dtype, so `q4f16` sails through model load and then
	// fails on the first generate, when ORT compiles the shader: "Program Cast
	// requires f16 but the device does not support it". Dawn blocklists f16 on
	// every NVIDIA GPU under Vulkan (crbug.com/42251215), so every NVIDIA-on-Linux
	// visitor lands here. The q4 language model is the same weights without the
	// half-precision compute.
	webgpuNoF16: {
		embed_tokens: "fp32",
		speech_encoder: "fp32",
		language_model: "q4",
		conditional_decoder: "fp32",
	},
};

function post(type, data, transfer = [], requestId) {
	const msg = { type, data };
	if (requestId != null) msg.requestId = requestId;
	self.postMessage(msg, transfer);
}

function fail(message, requestId) {
	post("error", { message: String(message || "Unknown error") }, [], requestId);
}

function speakerCacheSet(id, value) {
	if (speakerCache.has(id)) speakerCache.delete(id);
	speakerCache.set(id, value);
	while (speakerCache.size > SPEAKER_CACHE_MAX) {
		const oldest = speakerCache.keys().next().value;
		speakerCache.delete(oldest);
	}
}

function invalidateSpeaker(id) {
	if (!id) {
		speakerCache.clear();
		return;
	}
	speakerCache.delete(id);
	for (const key of [...speakerCache.keys()]) {
		if (typeof key === "string" && key.startsWith(`${id}::`)) {
			speakerCache.delete(key);
		}
	}
}

async function ensureTransformers() {
	if (transformers) return transformers;
	transformers = await import(/* @vite-ignore */ TRANSFORMERS_URL);
	const { env } = transformers;
	if (env) {
		if ("allowLocalModels" in env) env.allowLocalModels = false;
		if (env.backends?.onnx?.wasm) {
			env.backends.onnx.wasm.numThreads = 1;
			env.backends.onnx.wasm.proxy = false;
			// Prefer same-origin ORT WASM over jsDelivr CDN.
			env.backends.onnx.wasm.wasmPaths = WASM_PATHS;
		}
	}
	return transformers;
}

async function checkWebGPU() {
	if (!navigator.gpu) return { available: false, reason: "WebGPU not supported" };
	try {
		const adapter = await navigator.gpu.requestAdapter();
		if (!adapter) return { available: false, reason: "No GPU adapter found" };
		return { available: true, f16: !!adapter.features?.has("shader-f16") };
	} catch (e) {
		return { available: false, reason: e?.message || String(e) };
	}
}

async function load(data = {}, requestId) {
	const { ChatterboxModel, AutoProcessor } = await ensureTransformers();
	const webgpu = await checkWebGPU();
	const useDevice = data.device || (webgpu.available ? "webgpu" : "wasm");
	const useDtype =
		useDevice === "webgpu" && !webgpu.f16
			? DTYPE_CONFIGS.webgpuNoF16
			: DTYPE_CONFIGS[useDevice] || DTYPE_CONFIGS.wasm;

	processor = await AutoProcessor.from_pretrained(MODEL_ID);
	model = await ChatterboxModel.from_pretrained(MODEL_ID, {
		device: useDevice,
		dtype: useDtype,
		progress_callback: (progress) => {
			post("load:progress", progress);
		},
	});

	post(
		"load:complete",
		{
			device: useDevice,
			webgpu: webgpu.available,
			f16: !!webgpu.f16,
		},
		[],
		requestId,
	);
}

async function encodeSpeaker(data, requestId) {
	if (!model) throw new Error("Model not loaded");
	const { id, audioData } = data;
	const { Tensor } = await ensureTransformers();
	const audioFloat32 = new Float32Array(audioData);
	const audioTensor = new Tensor("float32", audioFloat32, [1, audioFloat32.length]);
	try {
		const result = await model.encode_speech(audioTensor);
		speakerCacheSet(id, result);
		post("encode_speaker:complete", { id }, [], requestId);
	} finally {
		try {
			audioTensor.dispose?.();
		} catch {
			/* ignore */
		}
	}
}

async function generate(data, requestId) {
	if (!model || !processor) throw new Error("Model not loaded");
	const { text, speakerId, exaggeration = 0.5 } = data;
	const speakerEmbeddings = speakerCache.get(speakerId);
	if (!speakerEmbeddings) {
		throw new Error(`Speaker "${speakerId}" not found in cache`);
	}

	const inputs =
		typeof processor._call === "function"
			? await processor._call(text)
			: await processor(text);

	const waveform = await model.generate({
		...inputs,
		...speakerEmbeddings,
		exaggeration,
		max_new_tokens: 256,
	});

	const waveformData = waveform.data;
	const buffer = waveformData.buffer.slice(
		waveformData.byteOffset,
		waveformData.byteOffset + waveformData.byteLength,
	);
	try {
		waveform.dispose?.();
	} catch {
		/* ignore */
	}
	post("generate:complete", { waveform: buffer, sampleRate: 24000 }, [buffer], requestId);
}

self.addEventListener("message", (e) => {
	const { type, data, requestId } = e.data || {};
	if (type === "invalidate_speaker") {
		invalidateSpeaker(data?.id);
		return;
	}
	queue = queue
		.then(async () => {
			try {
				switch (type) {
					case "check_webgpu":
						post("check_webgpu:complete", await checkWebGPU(), [], requestId);
						break;
					case "load":
						await load(data || {}, requestId);
						break;
					case "encode_speaker":
						await encodeSpeaker(data, requestId);
						break;
					case "generate":
						await generate(data, requestId);
						break;
					default:
						fail(`Unknown message type: ${type}`, requestId);
				}
			} catch (err) {
				fail(err?.message || String(err), requestId);
			}
		})
		.catch(() => {});
});

post("ready", {});
