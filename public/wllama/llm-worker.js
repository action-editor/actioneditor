/**
 * llm-worker.js — Web Worker for wllama LLM inference.
 *
 * Runs wllama WASM inference off the main thread so the UI never freezes.
 * Communicates via postMessage:
 *
 *   Main → Worker:
 *     { type: 'init', wasmPath, modelUrl, mmprojUrl?, config }
 *       config.compat = { worker, wasm }: same-origin copies of the CPU-only
 *       build wllama falls back to when the browser lacks JSPI or Memory64.
 *       Without it wllama fetches that build from jsdelivr at runtime.
 *       mmprojUrl: the vision projector of a multimodal GGUF (SmolVLM,
 *       Qwen2.5-VL); the model then takes pictures in a completion.
 *     { type: 'complete', messages, options, images? }
 *       options.schema: a JSON Schema llama.cpp compiles to a grammar, so the
 *       reply is valid JSON of that shape. options.thinking: let a Qwen 3.x
 *       model reason first (off by default). options.beginning: what the last
 *       user message begins with, and later ones do too (readBeginning).
 *       images: encoded picture bytes (JPEG/PNG ArrayBuffers) that go in front
 *       of the last user message.
 *     { type: 'dispose' }
 *     { type: 'end' }
 *       Stop the model's program at once, whatever it is doing: this worker is let go of next.
 *
 *   Worker → Main:
 *     { type: 'progress', progress, message, cached? }
 *       cached: the model is read from this origin's OPFS copy, not downloaded.
 *       Also during an answer, when the model is loaded again first (nearlyFull).
 *     { type: 'init-done' }
 *     { type: 'working', requestId }
 *       The model is still being read, or the prompt read or answered (at most one every
 *       WORKING_EVERY_MS). A load has no requestId.
 *     { type: 'pulse', calculating }
 *       Every PULSE_EVERY_MS while a load or an answer is under way: whether the model's program
 *       is calculating or waits (lib/llm/backends/answer-stall.ts).
 *     { type: 'result', content, timings }
 *       timings: llama.cpp's own count and clock of the answer (prompt_n,
 *       prompt_ms, predicted_n, predicted_ms).
 *     { type: 'error', message, ended? }
 *       ended: the model's program is gone and answers nothing more. Only a new worker does.
 *     { type: 'disposed' }
 */

// wllama is normally used on the main thread, where `document` exists. Running
// the whole Wllama class inside this worker means some of its setup code (and
// emscripten's glue) hits an unguarded `document`, throwing "document is not
// defined" after the model download finishes. Provide a minimal shim so paths
// like wllama's `absoluteUrl` (which resolves against `document.baseURI`) and
// emscripten's `document?.currentScript` behave as they do on the main thread.
if (typeof document === "undefined") {
	self.document = { baseURI: self.location.href, currentScript: null };
}

// Dynamic import of the wllama ESM bundle (pre-copied to public/)
let Wllama = null;
let instance = null;
/** Why the model's program ended for good, or null while it runs. */
let ended = null;
/** The "init" message of the loaded model, to load it again with. */
let initData = null;

async function loadRuntime() {
	if (Wllama) return;
	// The file beside this one, by this one's own address: its `?v=` is the build
	// (lib/storage/asset-url.ts), so a browser that kept an older engine asks anew.
	const mod = await import(import.meta.url.replace("llm-worker.js", "wllama.esm.js"));
	Wllama = mod.Wllama;
}

async function handleInit(data) {
	await load(data);
	initData = data;

	let imageInput = false;
	try {
		imageInput = typeof instance.supportInputModality === "function" && instance.supportInputModality("image");
	} catch {
		/* a text-only model */
	}
	self.postMessage({ type: "init-done", imageInput });
}

async function load(data) {
	const { wasmPath, modelUrl, mmprojUrl, config } = data;

	await loadRuntime();

	// Dispose previous instance if any
	if (instance) {
		try { await instance.exit(); } catch { /* */ }
		instance = null;
		// Its memory is given back a moment later: two copies may not fit.
		await new Promise((resolve) => setTimeout(resolve, 200));
	}

	instance = new Wllama(
		{ default: wasmPath || "/wllama/wllama.wasm" },
		{ suppressNativeLog: true },
	);
	ended = null;

	// wllama's WebGPU build needs JSPI (WebAssembly.Suspending) and Memory64.
	// Elsewhere its constructor points at @wllama/wllama-compat on jsdelivr and
	// runs on the CPU. Point it at our vendored copy instead so the fallback is
	// same-origin and works offline. The main thread already knows it is a CPU
	// run and says so in the model notice.
	if (config?.compat?.worker && config?.compat?.wasm && typeof instance.setCompat === "function") {
		instance.setCompat({ worker: config.compat.worker, wasm: config.compat.wasm });
	}

	// Only forward memory-tuning params when the caller provided them (mobile
	// passes smaller batch sizes / quantized KV cache to keep the WASM heap
	// under the WKWebView memory ceiling). Undefined values fall back to
	// wllama's own defaults.
	const loadOpts = {
		n_ctx: config?.n_ctx ?? 4096,
		n_gpu_layers: config?.n_gpu_layers ?? 0,
		useCache: true,
	};
	if (config?.n_batch != null) loadOpts.n_batch = config.n_batch;
	if (config?.n_ubatch != null) loadOpts.n_ubatch = config.n_ubatch;
	if (config?.cache_type_k != null) loadOpts.cache_type_k = config.cache_type_k;
	if (config?.cache_type_v != null) loadOpts.cache_type_v = config.cache_type_v;
	if (config?.n_threads != null) loadOpts.n_threads = config.n_threads;

	// A multimodal model is the GGUF plus its projector; wllama downloads and
	// caches both under the model's URL.
	const source = mmprojUrl ? { url: modelUrl, mmprojUrl } : modelUrl;
	// wllama reports a cache hit as one progress call of size / size, which
	// read "Downloading: 2650 / 2650 MB" for the whole read from OPFS, so a
	// cached picture model looked like a 2.6 GB download on every QC. Say
	// which it is.
	let cached = await isModelCached(modelUrl, mmprojUrl);
	const progressCallback = ({ loaded, total }) => {
		if (total > 0) {
			const pct = loaded / total;
			const mb = (loaded / 1024 / 1024).toFixed(0);
			const totalMb = (total / 1024 / 1024).toFixed(0);
			self.postMessage({
				type: "progress",
				progress: pct * 0.9 + 0.05,
				cached,
				message: cached ? `Loading from this browser's cache: ${totalMb} MB` : `Downloading: ${mb} / ${totalMb} MB`,
			});
		}
	};
	try {
		// One download per model across this origin's tabs and session realms:
		// two realms fetching at once each truncated the other's OPFS file
		// (wllama opens it with truncate(0)), so neither copy validated and the
		// next load fetched it again. The second realm waits, then reads the
		// first one's copy.
		await withModelLock(modelUrl, async () => {
			if (!cached) cached = await isModelCached(modelUrl, mmprojUrl);
			await instance.loadModelFromUrl(source, { ...loadOpts, progressCallback });
		});
	} catch (err) {
		if (!isNoSpaceError(err)) throw err;
		// wllama writes every download into OPFS before loading it, so a full
		// disk (or a full origin quota) fails the write mid-file and leaves the
		// half-written copy holding the space. Drop it, then load the model from
		// memory: the same bytes, fetched into blobs, never saved.
		self.postMessage({
			type: "progress",
			progress: 0.05,
			message: "This browser has no storage left for the model; loading it without saving…",
		});
		await dropCachedModel(source).catch(() => {});
		await loadFromMemory(source, loadOpts, progressCallback);
	}

	// When the program aborts (WebGPU ran out of memory, say) wllama fails the question under way
	// and stays silent on every later one, which then waits for ever. An abort with no question
	// under way is told to nobody. So it is remembered here.
	instance.proxy?.worker?.addEventListener("message", (e) => {
		const { verb, args } = e.data ?? {};
		if (verb === "signal.abort" && args?.[0] === "abort") ended = `the model's program ended: ${args[1] || "no reason given"}`;
	});
	usage = { start: heapBytes(), step: 0, answered: false };
	begun = "";
}

// An engine that fills up
//
// llama.cpp's server keeps the state of earlier questions, up to 8 GB of it,
// in an engine that holds 4 GB, and wllama 3.4.1 can neither limit that store
// nor empty it. Qwen 3.5 4B was full after 17 questions, and from then on every
// question failed until the page was reloaded. So the model is loaded again
// (a few seconds, from this browser's copy) before the memory is full. When the
// engine broke all the same, `ended` says so and the page starts a new worker.
const MB = 1024 * 1024;
const ENGINE_LIMIT = 4096 * MB;

/** The engine's memory right after loading, the most one question added to it, and whether one was answered. */
let usage = { start: 0, step: 0, answered: false };

/** The engine's memory now. It never shrinks. 0 with a wllama.esm.js that does not report it. */
function heapBytes() {
	return instance?.proxy?.heapBytes ?? 0;
}

/** Whether one more question may not fit. A model that leaves little room gets a smaller reserve, or it would load again for every question. */
function nearlyFull() {
	const reserve = Math.min(512 * MB, (ENGINE_LIMIT - usage.start) / 4);
	return usage.answered && ENGINE_LIMIT - heapBytes() < Math.max(usage.step, reserve);
}

/**
 * Whether the engine failed, and not the question. wllama's own refusals carry
 * a `type`. A RuntimeError is a crash: after one the engine fails every
 * question, or never replies again. Anything else ("Invalid magic number") is
 * an exception inside it: full memory, or, on an engine that has done nothing
 * yet, a question this model cannot take.
 */
function engineBroke(err) {
	if (err?.type || err?.name === "AbortError") return false;
	return err?.name === "RuntimeError" || usage.answered || heapBytes() > usage.start;
}

/** Ask the engine, of a model loaded again when the question may not fit any more. */
async function answer(request) {
	request.abortSignal.throwIfAborted();
	if (nearlyFull()) {
		try {
			await load(initData);
		} catch (err) {
			ended = `the model did not load again: ${err?.message || err}`;
			throw err;
		}
		request.abortSignal.throwIfAborted();
	}
	const before = heapBytes();
	try {
		const response = await instance.createChatCompletion(request);
		usage.answered = true;
		usage.step = Math.max(usage.step, heapBytes() - before);
		return response;
	} catch (err) {
		if (engineBroke(err)) ended ??= `the model's program broke: ${err?.message || err}`;
		throw err;
	}
}

/** The beginning this copy of the model has read on its own. */
let begun = "";

/**
 * Read on its own, once, what a question begins with and later ones do too.
 *
 * In a model with recurrent layers (Qwen 3.5) or a sliding window (Gemma) llama.cpp can go back only
 * to where it noted the state: 128 tokens and 4 before the end of each prompt. A question that went
 * another way before that was read from its first word: behind a list of 60 tools, with one clip
 * changed on the timeline, 1,390 tokens in 21 s. After this it is 440 in 7 (Mac M2 Pro, 2026-12-30).
 */
async function readBeginning(request, beginning) {
	const before = request.messages.slice(0, -1);
	const last = request.messages[before.length];
	if (typeof beginning !== "string" || !beginning || typeof last?.content !== "string" || !last.content.startsWith(beginning)) return;
	const key = JSON.stringify([before, beginning]);
	// A model that is loaded again for this question (nearlyFull) knows nothing any more.
	if (begun === key && !nearlyFull()) return;
	const { response_format: _format, ...rest } = request;
	try {
		await answer({ ...rest, messages: [...before, { ...last, content: beginning }], max_tokens: 1 });
	} catch (err) {
		// What else is wrong the question itself says.
		if (ended) throw err;
	}
	// Stopped while it was read: the next question reads it.
	request.abortSignal.throwIfAborted();
	begun = key;
}

/** Whether wllama's OPFS cache holds a valid copy of the model (and its projector). */
async function isModelCached(modelUrl, mmprojUrl) {
	try {
		const mm = instance?.modelManager;
		if (!mm || typeof mm.getModels !== "function") return false;
		const models = await mm.getModels();
		return models.some((m) => m.url === modelUrl && (!mmprojUrl || m.mmprojUrl === mmprojUrl));
	} catch {
		return false;
	}
}

/** Run `fn` under an origin-wide Web Lock named for the model, or directly where there are no locks. */
async function withModelLock(modelUrl, fn) {
	const locks = self.navigator?.locks;
	if (!locks || typeof locks.request !== "function") return fn();
	return locks.request(`wllama-model:${modelUrl}`, fn);
}

// "Model file not found" right after a download is the same failure without
// the words: the browser's storage did not keep the file (seen 2026-12-06 in
// a GPU-less Hugging Face Space's headless tab, whose storage has a small
// quota), so wllama's cache list comes back without it.
const NO_SPACE_RE = /no space available|quota ?exceeded|FileSystemSyncAccessHandle|Model file not found/i;

function isNoSpaceError(err) {
	return NO_SPACE_RE.test(String(err?.message || err || ""));
}

/** Every file of a model: each part of a split one, and its projector. */
function sourceUrls(source) {
	const url = typeof source === "string" ? source : source.url;
	const parts = instance?.modelManager?.constructor?.parseModelUrl?.(url) ?? [url];
	return source && typeof source === "object" && source.mmprojUrl ? [...parts, source.mmprojUrl] : parts;
}

/** Remove the model's files (and their metadata twins) from wllama's OPFS cache. */
async function dropCachedModel(source) {
	const cm = instance?.cacheManager ?? instance?.modelManager?.cacheManager;
	if (!cm) return;
	const names = await Promise.all(sourceUrls(source).map((u) => cm.getNameFromURL(u)));
	await cm.deleteMany((f) => names.includes(f.name));
	try {
		const root = await navigator.storage.getDirectory();
		const dir = await root.getDirectoryHandle("cache", { create: false });
		for (const name of names) await dir.removeEntry(`__metadata__${name}`).catch(() => {});
	} catch {
		/* no cache dir */
	}
}

/**
 * Fetch the GGUF (and projector) into memory and load from the blobs. wllama
 * tells the projector apart by its header, so order does not matter. A
 * download that fails here throws the storage message the chat can act on.
 */
async function loadFromMemory(source, loadOpts, progressCallback) {
	const urls = sourceUrls(source);
	const blobs = [];
	let done = 0;
	let total = 0;
	const heads = await Promise.all(urls.map((u) => fetch(u, { method: "HEAD" }).catch(() => null)));
	for (const h of heads) total += h?.ok ? Number(h.headers.get("content-length")) || 0 : 0;
	for (const url of urls) {
		const res = await fetch(url);
		// In the words of the engine's own download (lib/llm/backends/load-stall.ts reads them).
		const refused = (why) => new Error(`model download: ${why} from ${new URL(url, self.location.href).host}`);
		if (!res.ok || !res.body) throw refused(`HTTP ${res.status}`);
		const parts = [];
		const reader = res.body.getReader();
		for (;;) {
			const { value, done: end } = await reader.read();
			if (end) break;
			parts.push(value);
			done += value.byteLength;
			if (total > 0) progressCallback({ loaded: done, total });
		}
		const blob = new Blob(parts);
		if ((await blob.slice(0, 4).text()) !== "GGUF") throw refused("not a model file");
		blobs.push(blob);
	}
	try {
		await instance.loadModel(blobs, loadOpts);
	} catch (err) {
		if (!isNoSpaceError(err)) throw err;
		const gb = (total / 1024 ** 3).toFixed(1);
		throw new Error(
			`This browser has no storage left for the model (${gb} GB). Free disk space or clear a model cache under Settings → AI Models, then try again.`,
		);
	}
}

/** How often a load or a completion under way says so. */
const WORKING_EVERY_MS = 2000;
let toldAt = 0;

/** A step is finished: a piece of the model's file or of the prompt read, a word written. */
function tellWorking(requestId) {
	const now = Date.now();
	if (now - toldAt < WORKING_EVERY_MS) return;
	toldAt = now;
	self.postMessage({ type: "working", requestId });
}

/** How often the page hears what the model's program does. */
const PULSE_EVERY_MS = 5000;

/** The program answers a message with no id at once (a line of its log), unless it is calculating. */
const PING = { verb: "ping" };

/** Run a load or an answer, and tell the page meanwhile whether the model's program calculates or waits. */
async function withPulse(run, requestId) {
	let program = null;
	let answered = true;
	const hear = (e) => {
		const { verb, args, callbackId } = e.data ?? {};
		if (args?.[1]?.verb === PING.verb) answered = true;
		// It asks for the next piece of the model's file, or is done with what it was told.
		else if (callbackId || verb === "fs.read_req") tellWorking(requestId);
	};
	const timer = setInterval(() => {
		// A load brings its program up part-way.
		const now = instance?.proxy?.worker ?? null;
		if (now !== program) {
			program?.removeEventListener("message", hear);
			now?.addEventListener("message", hear);
			program = now;
			answered = true;
		}
		if (!program) return;
		self.postMessage({ type: "pulse", calculating: !answered });
		answered = false;
		program.postMessage(PING);
	}, PULSE_EVERY_MS);
	try {
		return await run();
	} finally {
		clearInterval(timer);
		program?.removeEventListener("message", hear);
	}
}

/** Steps an answer may take beside its words: the pieces of the prompt, the pictures. Past them it goes round in circles. */
const SPARE_STEPS = 2000;

/**
 * The abort signal wllama asks before every step (each piece of the prompt it reads, each word it
 * writes). Being asked is the sign that the answer moves, however slowly: tell the page.
 */
function signalThatTells(signal, requestId, maxSteps) {
	toldAt = Date.now();
	let steps = 0;
	return {
		get aborted() {
			if (++steps > maxSteps) {
				ended = "the model goes round in circles";
				return true;
			}
			tellWorking(requestId);
			return signal.aborted;
		},
		throwIfAborted: () => signal.throwIfAborted(),
		// wllama writes the whole request out as JSON: this is not part of it.
		toJSON: () => undefined,
	};
}

async function handleComplete(data) {
	if (ended) throw new Error(ended);
	if (!instance || !instance.isModelLoaded()) {
		throw new Error("Model not loaded in worker");
	}

	const { messages, options } = data;
	const images = Array.isArray(data.images) ? data.images.filter((b) => b instanceof ArrayBuffer && b.byteLength > 0) : [];
	if (images.length > 0) {
		// The pictures sit in front of the words of the last user message, in
		// the order the prompt labels them (Picture 1…N).
		const last = messages[messages.length - 1];
		if (!last || last.role !== "user") throw new Error("images need a user message");
		if (typeof instance.supportInputModality === "function" && !instance.supportInputModality("image")) {
			throw new Error("The loaded model does not take pictures (no mmproj).");
		}
		last.content = [
			...images.map((buf) => ({ type: "image", data: buf })),
			{ type: "text", text: typeof last.content === "string" ? last.content : "" },
		];
	}

	const request = {
		messages,
		max_tokens: options?.maxTokens ?? 2048,
		temperature: options?.temperature ?? 0.3,
		// Qwen 3.x templates think unless told not to. Every caller here wants
		// the answer, so thinking is opt-in. Templates without the variable
		// ignore it.
		chat_template_kwargs: { enable_thinking: options?.thinking === true },
	};
	// Constrained decoding. wllama forwards the whole request to llama.cpp,
	// which turns the schema into a grammar itself. (The old crash, "Cannot
	// pass non-string to std::string", came from the WebLLM backend being
	// handed an object where it wants a string; it never applied here.)
	if (options?.schema && typeof options.schema === "object" && !Array.isArray(options.schema)) {
		request.response_format = {
			type: "json_schema",
			json_schema: { name: "out", schema: options.schema },
		};
	}
	// wllama checks abortSignal between result chunks; the backend's "abort"
	// message (a cancel from the work list, the chat's Stop) trips it.
	request.abortSignal = signalThatTells(aborts.get(data.requestId).signal, data.requestId, request.max_tokens + SPARE_STEPS);
	await readBeginning(request, options?.beginning);
	const response = await answer(request);

	// wllama's getResponse() returns its initial `null` when the result queue
	// yields nothing. Surface that as a real message instead of letting the
	// property read below throw an opaque TypeError.
	if (!response) {
		throw new Error("wllama returned no result (empty completion queue)");
	}

	const content = response.choices?.[0]?.message?.content ?? "";
	self.postMessage({ type: "result", content, timings: response.timings ?? null, requestId: data.requestId });
}

async function handleDispose() {
	if (instance) {
		try { await instance.exit(); } catch { /* */ }
		instance = null;
	}
	self.postMessage({ type: "disposed" });
}

// Message handler
//
// A single wllama instance has one shared result queue, so overlapping
// inferences trample each other: one caller drains the queue and the others get
// `null` back from getResponse(). `onmessage` being async does NOT serialize
// handlers, so callers that fan out (e.g. a Promise.all of scoring calls) used
// to race here. Every message is therefore funnelled through one promise chain,
// which also keeps init/dispose from interleaving with an in-flight completion.
let queue = Promise.resolve();
/** Completions by requestId, waiting or running: an "abort" message stops one mid-generation, or before its turn. */
const aborts = new Map();

async function handleMessage(data) {
	const { type } = data;
	switch (type) {
		case "init":
			self.postMessage({ type: "progress", progress: 0, message: "Loading wllama runtime…" });
			await withPulse(() => handleInit(data));
			break;
		case "complete":
			await withPulse(() => handleComplete(data), data.requestId);
			break;
		case "dispose":
			await handleDispose();
			break;
		default:
			throw new Error(`Unknown message type: ${type}`);
	}
}

self.onmessage = (e) => {
	const data = e.data;
	// Not queued: the queue is busy with the very completion this stops.
	if (data?.type === "abort") {
		aborts.get(data.requestId)?.abort();
		return;
	}
	// Nor this: a program that stands still holds the queue up.
	if (data?.type === "end") {
		instance?.proxy?.worker?.terminate();
		return;
	}
	if (data?.type === "complete") aborts.set(data.requestId, new AbortController());
	queue = queue.then(() =>
		handleMessage(data)
			.catch((err) => {
				self.postMessage({
					type: "error",
					message: err?.message || String(err),
					stack: err?.stack || null,
					requestId: data.requestId,
					...(ended ? { ended: true, message: ended } : {}),
				});
			})
			.finally(() => aborts.delete(data.requestId)),
	);
};
