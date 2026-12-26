/**
 * Module Web Worker: Kokoro TTS + Whisper STT via same-origin vendored bundles
 * (/cfs-web/kokoro-engine.js, /lib/transformers/transformers.min.js + ORT wasm).
 * Mirrors ExtensibleContentExtension sandbox/quality-check.js (synthesise + transcribe).
 *
 * Diagnostics protocol:
 *   - posts { type: "ready" } once after script eval succeeds
 *   - posts { type: "fatal", error, stack } from self.onerror / unhandledrejection
 *   - posts { type: "result", id, ok: false, error } for any per-call failure
 * The shim treats `fatal` as a permanent worker death and nulls out its reference
 * so subsequent calls fail fast (or fall back to silent TTS) instead of hanging
 * on a dead worker forever.
 */
const ORIGIN = typeof self !== "undefined" && self.location && self.location.origin ? self.location.origin : "";
// Where Transformers.js, its wasm and the speech data are: the app's own
// address unless cfs-web-ai.js was given an asset origin (it writes
// __BLOB_ASSETS above this file, as it does __BLOB_ORIGIN).
const ASSETS = (typeof __BLOB_ASSETS !== "undefined" && __BLOB_ASSETS) || ORIGIN;

let asrPipeline = null;
let asrModelId = null;
/** stt-model.js, once ensureAsr has imported it. */
let sttMod = null;

function safePost(payload) {
	try {
		self.postMessage(payload);
	} catch (_) {
		/* never throw out of error handlers */
	}
}

function describeError(err) {
	if (!err) return { message: "unknown" };
	if (typeof err === "string") return { message: err };
	const out = {};
	if (typeof err.message === "string") out.message = err.message;
	if (typeof err.name === "string") out.name = err.name;
	if (typeof err.stack === "string") out.stack = err.stack.slice(0, 4000);
	if (typeof err.filename === "string") out.filename = err.filename;
	if (typeof err.lineno === "number") out.lineno = err.lineno;
	if (typeof err.colno === "number") out.colno = err.colno;
	if (!out.message) out.message = String(err);
	return out;
}

self.addEventListener("error", (ev) => {
	safePost({
		type: "fatal",
		source: "error",
		error: describeError(ev && (ev.error || ev)),
	});
});
self.addEventListener("unhandledrejection", (ev) => {
	safePost({
		type: "fatal",
		source: "unhandledrejection",
		error: describeError(ev && ev.reason),
	});
});

function emitProgress(stage, ev) {
	if (!ev || typeof ev !== "object") {
		safePost({ type: "progress", stage, status: "init" });
		return;
	}
	const file = ev.file ?? ev.name ?? "";
	const loaded = typeof ev.loaded === "number" ? ev.loaded : undefined;
	const total = typeof ev.total === "number" ? ev.total : undefined;
	const status = ev.status ?? "";
	safePost({
		type: "progress",
		stage,
		file: String(file),
		loaded,
		total,
		status: String(status),
	});
}

// The Claude artifact runs these models on the CPU and carries only the CPU
// build of onnxruntime (ort-wasm-simd-threaded.{mjs,wasm}, 11 MB). Naming
// that pair keeps transformers.js (a WebGPU build) from asking for the 21.6 MB
// .jsep.wasm, which the artifact cannot hold. The website keeps the folder.
const inArtifact = () => typeof __BLOB_ARTIFACT !== "undefined" && __BLOB_ARTIFACT === true;
function ortWasmPaths() {
	const base = `${ASSETS}/lib/transformers/`;
	return inArtifact() ? { mjs: `${base}ort-wasm-simd-threaded.mjs`, wasm: `${base}ort-wasm-simd-threaded.wasm` } : base;
}

// Kokoro speech: model through transformers.js, phonemes from
// /generated/speech-g2p (kokoro-engine.js says why not kokoro-js).
let kokoroEngine = null;
let kokoroLoaded = false;
async function getKokoroEngine() {
	if (!kokoroEngine) {
		const { createKokoroEngine } = await import(new URL("/cfs-web/kokoro-engine.js", ORIGIN).href);
		kokoroEngine = createKokoroEngine({
			origin: ORIGIN,
			assets: ASSETS,
			wasmPaths: ortWasmPaths(),
			onProgress: (e) => emitProgress("tts", e),
		});
	}
	return kokoroEngine;
}

async function ensureKokoro() {
	const engine = await getKokoroEngine();
	await engine.load();
	kokoroLoaded = true;
	return engine;
}

/** Errors name the voice; nothing falls back to another voice. */
async function runTts(text, voice) {
	const engine = await ensureKokoro();
	return engine.generate(text, voice || "af_heart");
}

async function ensureAsr() {
	if (asrPipeline) return asrPipeline;
	let mod;
	try {
		mod = await import(`${ASSETS}/lib/transformers/transformers.min.js`);
	} catch (e) {
		throw new Error(`Failed to import transformers.min.js: ${(e && e.message) || e}`);
	}
	try {
		sttMod = await import(new URL("/cfs-web/stt-model.js", ORIGIN).href);
	} catch (e) {
		throw new Error(`Failed to import stt-model.js: ${(e && e.message) || e}`);
	}
	const { pipeline, env } = mod;
	const { loadAsrPipeline } = sttMod;
	if (!pipeline) throw new Error("transformers.min.js did not export pipeline");
	if (!loadAsrPipeline) throw new Error("stt-model.js did not export loadAsrPipeline");
	const wasmBase = ortWasmPaths();
	if (env) {
		env.allowLocalModels = false;
		env.useBrowserCache = true;
		env.useWasmCache = true;
		if (env.backends?.onnx?.wasm) {
			env.backends.onnx.wasm.wasmPaths = wasmBase;
			env.backends.onnx.wasm.numThreads = 1;
			env.backends.onnx.wasm.proxy = false;
		}
	}
	const { asr, plan } = await loadAsrPipeline(pipeline, {
		forceWasm: inArtifact(),
		repo: inArtifact() ? sttMod.STT_ARTIFACT_REPO : undefined,
		progress_callback: (e) => emitProgress("stt", e),
		onFallback: (failed, err, next) => {
			safePost({
				type: "progress",
				stage: "stt",
				status: "fallback",
				file: `${failed.repo} → ${next ? next.repo : "none"}`,
			});
			try {
				console.warn("[CFS STT] load failed, falling back:", failed.repo, (err && err.message) || err);
			} catch (_) {
				/* ignore */
			}
		},
	});
	asrPipeline = asr;
	asrModelId = plan.repo;
	safePost({ type: "stt-model", model: plan.repo, device: plan.device, dtype: plan.dtype });
	return asrPipeline;
}

function parseWhisperResult(result) {
	if (Array.isArray(result) && result.length) {
		const merged = parseWhisperResult(result[0]);
		for (let i = 1; i < result.length; i++) {
			const next = parseWhisperResult(result[i]);
			merged.text = [merged.text, next.text].filter(Boolean).join(" ");
			merged.words = merged.words.concat(next.words);
		}
		return merged;
	}
	let text = "";
	let words = [];
	if (typeof result === "string") {
		text = result;
	} else if (result && result.text) {
		text = result.text;
	}
	if (Array.isArray(result && result.chunks)) {
		if (!text) text = result.chunks.map((c) => c.text || "").join(" ");
		words = result.chunks
			.filter((c) => c && c.text && String(c.text).trim())
			.map((c) => {
				const ts = Array.isArray(c.timestamp) ? c.timestamp : [];
				return {
					text: String(c.text).trim(),
					start: typeof ts[0] === "number" ? ts[0] : -1,
					end: typeof ts[1] === "number" ? ts[1] : -1,
				};
			})
			.filter((w) => w.start >= 0 && w.end >= 0 && w.end > w.start);
	}
	try {
		console.log("[STT] raw", JSON.stringify(result).slice(0, 1500));
	} catch (_) {
		/* ignore */
	}
	return { text: String(text || "").trim(), words };
}

async function runStt(audioData, sampleRate, language) {
	const pipe = await ensureAsr();

	// audioData is a Float32Array of mono 16kHz samples (decoded on the main thread)
	if (audioData instanceof Float32Array && sampleRate) {
		// No words is an answer (a minute of music, a silent clip), as on the page: thrown here, one
		// such minute ended the whole file's transcription.
		return sttMod.transcribeWords(pipe, audioData, { language });
	}

	// Legacy fallback: audioData is a Blob
	const audioBlob = audioData;
	const objectUrl = URL.createObjectURL(audioBlob);
	try {
		let parsed = parseWhisperResult(
			await pipe(objectUrl, { return_timestamps: "word", chunk_length_s: 29, stride_length_s: 5 }),
		);
		if (!parsed.words.length) {
			try {
				parsed = parseWhisperResult(await pipe(objectUrl, { return_timestamps: "word" }));
			} catch (_) {
				/* keep first result */
			}
		}
		if (!parsed.words.length) {
			throw new Error("Whisper returned no word timestamps");
		}
		return { text: parsed.text, words: parsed.words };
	} finally {
		URL.revokeObjectURL(objectUrl);
	}
}

self.onmessage = async (ev) => {
	const d = ev.data || {};
	const { type, id } = d;
	if (type === "ping") {
		safePost({ type: "pong" });
		return;
	}
	if (!id) return;
	try {
		if (type === "tts") {
			const blob = await runTts(d.text, d.voice);
			safePost({ type: "result", id, ok: true, blob });
		} else if (type === "stt") {
			// Prefer pre-decoded Float32Array samples from the main thread
			let audioData;
			let sampleRate;
			if (d.audioSamples) {
				audioData = new Float32Array(d.audioSamples.buffer || d.audioSamples);
				sampleRate = d.sampleRate || 16000;
			} else if (d.buffer) {
				audioData = new Blob([d.buffer], { type: d.mimeType || "application/octet-stream" });
				sampleRate = undefined;
			} else {
				throw new Error("No audio data");
			}
			const out = await runStt(audioData, sampleRate, d.language || null);
			safePost({
				type: "result",
				id,
				ok: true,
				text: out.text,
				words: out.words,
				language: out.language || null,
				model: asrModelId,
			});
		} else if (type === "preload") {
			// Load ahead of the first generate call so the browser AI manager can
			// count the model and report download progress (lib/browser-ai).
			if (d.kind === "tts") await ensureKokoro();
			else if (d.kind === "stt") await ensureAsr();
			else throw new Error("Unknown preload kind");
			safePost({ type: "result", id, ok: true, model: d.kind === "stt" ? asrModelId : "kokoro" });
		} else if (type === "unload") {
			// Drop the instance so its ORT sessions can be collected. The page side
			// terminates this worker once both models are gone.
			if (d.kind === "tts" || !d.kind) {
				try {
					if (kokoroEngine) await kokoroEngine.dispose();
				} catch (_) {}
				kokoroLoaded = false;
			}
			if (d.kind === "stt" || !d.kind) {
				try {
					if (asrPipeline && typeof asrPipeline.dispose === "function") await asrPipeline.dispose();
				} catch (_) {}
				asrPipeline = null;
				asrModelId = null;
			}
			safePost({ type: "result", id, ok: true, loaded: { tts: kokoroLoaded, stt: !!asrPipeline } });
		} else {
			safePost({ type: "result", id, ok: false, error: "Unknown message type" });
		}
	} catch (e) {
		safePost({ type: "result", id, ok: false, error: (e && e.message) || String(e) });
	}
};

safePost({ type: "ready" });
