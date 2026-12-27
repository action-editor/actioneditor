/**
 * In-browser Kokoro TTS + Whisper STT bridge for the editor.
 *
 * Tries to run the heavy ONNX inference in a module Web Worker (so it doesn't
 * block the editor UI); Whisper on a graphics card runs on the page (sttRunsOnPage).
 * If the worker fails to initialise — Chrome occasionally
 * surfaces module-worker module-graph failures as sparse `error` events with
 * no message under COEP `credentialless` — we transparently fall back to the
 * main thread instead of leaving the user with silent narration.
 *
 * Public surface (consumed by `lib/openreel-service-bridge.ts`, `lib/browser-transcribe.ts` etc.):
 *   - window.__CFS_ttsGenerate(text, opts)        → Promise<Blob>
 *   - window.__CFS_sttGenerate(audioBlob, opts)   → Promise<{ text, words? }>
 *   - window.__CFS_sttModelId                     → Hugging Face repo actually loaded
 *   - window.__CFS_subscribeAiProgress(fn)        → unsubscribe()
 *       fn receives { type: "progress" | "fatal" | "ready" | "info", ... }
 *   - window.__CFS_aiBackendStatus()              → { backend, dead, ready, reason }
 *   - window.__CFS_preloadAi("tts" | "stt")       → Promise<{ ok, model? }>
 *   - window.__CFS_unloadAi("tts" | "stt")        → Promise<void>
 *   - window.__CFS_aiLoaded()                     → { tts, stt }
 *       Used by the browser AI manager (lib/browser-ai) to load a model ahead
 *       of its first use, count it, and free it when memory is needed.
 */
(function (global) {
	"use strict";

	var ORIGIN = global.location && global.location.origin ? global.location.origin : "";
	var WORKER_URL = "/cfs-web/cfs-web-ai-worker.js";
	var KOKORO_URL = "/cfs-web/kokoro-engine.js";
	var G2P_URL = "/generated/speech-g2p/speech-g2p.js";
	var TRANSFORMERS_URL = "/lib/transformers/transformers.min.js";
	// Where the libraries, wasm builds and speech data are: this app's own
	// address, or the asset origin when the app published one before loading
	// this file (publishAssetOrigin in lib/storage/asset-url.ts). The worker,
	// the Kokoro engine, its pronunciation rules and stt-model.js are always
	// this app's own files.
	var ASSETS = (typeof global.__AE_ASSET_ORIGIN__ === "string" && global.__AE_ASSET_ORIGIN__) || ORIGIN;
	/** The Claude artifact (its page carries this manifest): it holds Whisper's processor files only. */
	function inClaudeArtifact() {
		try {
			return typeof document !== "undefined" && !!document.getElementById("claude-artifacts-manifest");
		} catch (_) {
			return false;
		}
	}
	var REMOTE = ASSETS !== ORIGIN;
	function heavy(path) {
		return REMOTE ? ASSETS + path : path;
	}
	// In the Claude artifact: the CPU build's own pair (cfs-web-ai-worker.js ortWasmPaths says why).
	var ORT_WASM_BASE = inClaudeArtifact()
		? { mjs: ASSETS + "/lib/transformers/ort-wasm-simd-threaded.mjs", wasm: ASSETS + "/lib/transformers/ort-wasm-simd-threaded.wasm" }
		: ASSETS + "/lib/transformers/";

	var listeners = new Set();
	function emit(d) {
		listeners.forEach(function (fn) {
			try {
				fn(d);
			} catch (_) {}
		});
	}
	global.__CFS_subscribeAiProgress = function (fn) {
		if (typeof fn !== "function") return function () {};
		listeners.add(fn);
		return function () {
			listeners.delete(fn);
		};
	};

	/* ---------------- HEAD preflight so next failure is diagnosable ---------------- */
	var preflightPromise = null;
	function preflightAssets() {
		if (preflightPromise) return preflightPromise;
		var urls = [
			WORKER_URL,
			KOKORO_URL,
			G2P_URL,
			heavy(TRANSFORMERS_URL),
			"/cfs-web/stt-model.js",
			heavy("/lib/transformers/ort-wasm-simd-threaded.wasm"),
			heavy("/lib/transformers/ort-wasm-simd-threaded.jsep.wasm"),
			// ONNX Runtime Web 1.20+ JSEP loader. Missing this causes:
			// "no available backend found. ERR: [wasm] TypeError: Failed to
			// fetch dynamically imported module: …jsep.mjs"
			heavy("/lib/transformers/ort-wasm-simd-threaded.jsep.mjs"),
			heavy("/lib/transformers/ort-wasm-simd-threaded.mjs"),
		];
		preflightPromise = Promise.all(
			urls.map(function (u) {
				return fetch(u, { method: "HEAD", credentials: REMOTE ? "same-origin" : "include" })
					.then(function (r) {
						return { url: u, ok: r.ok, status: r.status };
					})
					.catch(function (e) {
						return { url: u, ok: false, status: 0, error: (e && e.message) || String(e) };
					});
			}),
		).then(function (results) {
			var missing = results.filter(function (r) {
				return !r.ok;
			});
			if (missing.length) {
				var summary = missing
					.map(function (r) {
						return r.url + " → " + (r.status || "fetch error: " + (r.error || ""));
					})
					.join(", ");
				return { ok: false, summary: summary };
			}
			return { ok: true };
		});
		return preflightPromise;
	}

	/* ---------------- Worker backend ---------------- */
	var worker = null;
	var workerDead = false;
	var workerDeadReason = "";
	var workerReady = false;
	var nextId = 1;
	/** @type {Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void }>} */
	var pending = new Map();

	function describeErrorEvent(e) {
		if (!e) return "unknown worker error";
		var parts = [];
		if (e.message) parts.push(String(e.message));
		if (e.filename) parts.push("at " + String(e.filename) + (e.lineno ? ":" + e.lineno : ""));
		if (e.error && e.error.message && e.error.message !== e.message) {
			parts.push(String(e.error.message));
		}
		if (parts.length) return parts.join(" — ");
		return "Worker failed to initialise (sparse error event — module worker likely couldn't load).";
	}

	function killWorker(reason) {
		if (workerDead) return;
		workerDead = true;
		workerDeadReason = reason || "Worker terminated";
		if (worker) {
			try {
				worker.terminate();
			} catch (_) {}
		}
		worker = null;
		var err = new Error(workerDeadReason);
		var queued = Array.from(pending.entries());
		pending.clear();
		emit({ type: "fatal", error: workerDeadReason });
		try {
			console.warn("[CFS AI] worker dead — falling back to main thread:", workerDeadReason);
		} catch (_) {}
		// Reroute every queued call to the main-thread backend rather than
		// rejecting them. The user gets actual TTS instead of silent audio.
		queued.forEach(function (entry) {
			var p = entry[1];
			var pendingCall = p.__call;
			if (!pendingCall) {
				p.reject(err);
				return;
			}
			runOnMainThread(pendingCall).then(p.resolve, p.reject);
		});
	}

	var workerBlobUrl = null;
	/** The in-flight fetch of the worker source, so a first call can wait for it instead of loading a main-thread copy. */
	var workerFetchPromise = null;
	/** Which models the worker holds, so an unload of the last one can terminate it. */
	var workerHolds = { tts: false, stt: false };

	function getWorker() {
		if (workerDead) return null;
		if (worker) return worker;
		if (typeof Worker === "undefined") {
			workerDead = true;
			workerDeadReason = "Web Worker unsupported";
			return null;
		}
		// If we haven't fetched the worker Blob URL yet, kick off the fetch
		// and return null (caller will use main-thread for this first call;
		// the worker will be ready for subsequent calls).
		if (!workerBlobUrl) {
			if (workerFetchPromise) return null;
			workerFetchPromise = fetch(WORKER_URL, { credentials: "same-origin" })
				.then(function (r) {
					if (!r.ok) throw new Error("HTTP " + r.status);
					return r.text();
				})
				.then(function (text) {
					// Inside a blob: worker, self.location.origin is "null" (literal
					// string), so the worker's `ORIGIN` constant would be wrong.
					// Prepend a line that sets it to the real page origin.
					var preamble = "const __BLOB_ORIGIN = " + JSON.stringify(ORIGIN) + ";\n" +
						"const __BLOB_ASSETS = " + JSON.stringify(ASSETS) + ";\n" +
						"const __BLOB_ARTIFACT = " + JSON.stringify(inClaudeArtifact()) + ";\n";
					// The worker defines ORIGIN on line 14 as:
					//   const ORIGIN = typeof self !== "undefined" && self.location && ...
					// We override it by rewriting that const to use our injected value.
					var patched = text.replace(
						/^const ORIGIN = .+$/m,
						"const ORIGIN = typeof __BLOB_ORIGIN !== 'undefined' ? __BLOB_ORIGIN : " +
						"(typeof self !== 'undefined' && self.location && self.location.origin ? self.location.origin : '');"
					);
					var blob = new Blob([preamble + patched], { type: "text/javascript" });
					workerBlobUrl = URL.createObjectURL(blob);
					try { console.log("[CFS AI] worker Blob URL ready"); } catch (_) {}
				})
				.catch(function (e) {
					try { console.warn("[CFS AI] failed to fetch worker for Blob URL:", e); } catch (_) {}
					workerDead = true;
					workerDeadReason = "Could not fetch AI worker: " + ((e && e.message) || String(e));
				});
			return null;
		}
		try {
			worker = new Worker(workerBlobUrl, { type: "module" });
		} catch (e) {
			killWorker("Could not create AI worker: " + ((e && e.message) || String(e)));
			return null;
		}
		worker.onmessage = function (ev) {
			var d = ev.data || {};
			if (d.type === "ready") {
				workerReady = true;
				emit({ type: "ready" });
				return;
			}
			if (d.type === "stt-model") {
				rememberSttModel(d.model, d.device, d.dtype);
				emit({
					type: "info",
					message: "Whisper " + d.model + " on " + (d.device || "unknown"),
				});
				return;
			}
			if (d.type === "progress") {
				emit(d);
				return;
			}
			if (d.type === "fatal") {
				var msg = (d.error && (d.error.message || d.error)) || "AI worker fatal error";
				killWorker("AI worker fatal: " + msg);
				return;
			}
			if (d.type === "result") {
				var p = pending.get(d.id);
				if (!p) return;
				pending.delete(d.id);
				if (!d.ok) {
					p.reject(new Error(d.error || "AI worker error"));
					return;
				}
				// Normalise to the same shape the main-thread path resolves
				// with, so dispatch() doesn't have to re-shape per backend:
				//   tts → Blob
				//   stt → { text, words? }
				var kind = p.__call && p.__call.kind;
				if (kind === "preload") {
					if (p.__call.target === "tts") workerHolds.tts = true;
					if (p.__call.target === "stt") {
						workerHolds.stt = true;
						if (d.model) rememberSttModel(d.model);
					}
					p.resolve({ ok: true, model: d.model });
				} else if (kind === "unload") {
					if (d.loaded) workerHolds = { tts: !!d.loaded.tts, stt: !!d.loaded.stt };
					p.resolve({ ok: true });
				} else if (kind === "tts") {
					workerHolds.tts = true;
					if (d.blob instanceof Blob) p.resolve(d.blob);
					else p.reject(new Error("Worker returned no audio blob"));
				} else {
					workerHolds.stt = true;
					if (d.model) rememberSttModel(d.model);
					p.resolve({
						text: String((d && d.text) || ""),
						words: d && d.words && d.words.length ? d.words : undefined,
						language: (d && d.language) || undefined,
					});
				}
			}
		};
		worker.onerror = function (e) {
			try {
				console.error("[CFS AI worker]", {
					message: e && e.message,
					filename: e && e.filename,
					lineno: e && e.lineno,
					colno: e && e.colno,
					error: e && e.error,
				});
			} catch (_) {}
			// Preflight subresources so the user knows which file (if any)
			// can't be reached from this context. Surface that as the kill
			// reason; otherwise we just say "sparse event".
			var base = describeErrorEvent(e);
			preflightAssets().then(function (p) {
				killWorker(p.ok ? base : base + " | unreachable: " + p.summary);
			});
		};
		worker.onmessageerror = function (e) {
			try {
				console.error("[CFS AI worker] messageerror", e);
			} catch (_) {}
			killWorker("Worker postMessage payload could not be deserialised");
		};
		return worker;
	}

	function rememberSttModel(model, device, dtype) {
		if (typeof model === "string" && model) {
			global.__CFS_sttModelId = model;
			if (device) global.__CFS_sttDevice = device;
			if (dtype) global.__CFS_sttDtype = dtype;
		}
	}

	/* ---------------- Main-thread backend ---------------- */
	var mtKokoro = null;
	var mtAsr = null;

	function emitMainProgress(stage, ev) {
		if (!ev || typeof ev !== "object") {
			emit({ type: "progress", stage: stage, status: "init" });
			return;
		}
		emit({
			type: "progress",
			stage: stage,
			file: String(ev.file || ev.name || ""),
			loaded: typeof ev.loaded === "number" ? ev.loaded : undefined,
			total: typeof ev.total === "number" ? ev.total : undefined,
			status: String(ev.status || ""),
		});
	}

	// Kokoro on the main thread: the same engine the worker runs.
	var mtKokoroEngine = null;
	async function ensureMainKokoro() {
		if (mtKokoro) return mtKokoro;
		emit({ type: "info", message: "Loading Kokoro TTS on main thread…" });
		if (!mtKokoroEngine) {
			var mod;
			try {
				mod = await import(/* @vite-ignore */ ORIGIN + KOKORO_URL);
			} catch (e) {
				throw new Error("Failed to import kokoro-engine.js: " + ((e && e.message) || String(e)));
			}
			mtKokoroEngine = mod.createKokoroEngine({
				origin: ORIGIN,
				assets: ASSETS,
				wasmPaths: ORT_WASM_BASE,
				onProgress: function (e) {
					emitMainProgress("tts", e);
				},
			});
		}
		await mtKokoroEngine.load();
		mtKokoro = mtKokoroEngine;
		return mtKokoro;
	}

	async function ensureMainAsr() {
		if (mtAsr) return mtAsr;
		emit({ type: "info", message: "Loading Whisper STT on main thread…" });
		var mod;
		var sttMod;
		try {
			mod = await import(/* @vite-ignore */ ASSETS + TRANSFORMERS_URL);
		} catch (e) {
			throw new Error("Failed to import transformers.min.js: " + ((e && e.message) || String(e)));
		}
		try {
			sttMod = await import(/* @vite-ignore */ ORIGIN + "/cfs-web/stt-model.js");
		} catch (e) {
			throw new Error("Failed to import stt-model.js: " + ((e && e.message) || String(e)));
		}
		var pipeline = mod.pipeline;
		var env = mod.env;
		var loadAsrPipeline = sttMod.loadAsrPipeline;
		if (!pipeline) throw new Error("transformers.min.js did not export pipeline");
		if (!loadAsrPipeline) throw new Error("stt-model.js did not export loadAsrPipeline");
		try {
			if (env) {
				env.allowLocalModels = false;
				env.useBrowserCache = true;
				env.useWasmCache = true;
				if (env.backends && env.backends.onnx && env.backends.onnx.wasm) {
					env.backends.onnx.wasm.wasmPaths = ORT_WASM_BASE;
					// Single-threaded — see kokoro-engine.js load() for why.
					env.backends.onnx.wasm.numThreads = 1;
					env.backends.onnx.wasm.proxy = false;
				}
			}
		} catch (_) {}
		var loaded = await loadAsrPipeline(pipeline, {
			forceWasm: inClaudeArtifact(),
			repo: inClaudeArtifact() ? sttMod.STT_ARTIFACT_REPO : undefined,
			progress_callback: function (e) {
				emitMainProgress("stt", e);
			},
			onFallback: function (failed, err, next) {
				emit({
					type: "info",
					message:
						"Whisper " +
						failed.repo +
						" failed; trying " +
						(next ? next.repo : "nothing"),
				});
			},
		});
		mtAsr = loaded.asr;
		rememberSttModel(loaded.plan.repo, loaded.plan.device, loaded.plan.dtype);
		emit({
			type: "info",
			message: "Whisper " + loaded.plan.repo + " on " + loaded.plan.device + " (main thread)",
		});
		return mtAsr;
	}

	/** Errors name the voice; nothing falls back to another voice. */
	async function runMainTts(text, voiceOpt) {
		var engine = await ensureMainKokoro();
		return engine.generate(text, voiceOpt || "af_heart");
	}

	function parseWhisperResult(result) {
		if (Array.isArray(result) && result.length) {
			var merged = parseWhisperResult(result[0]);
			for (var i = 1; i < result.length; i++) {
				var next = parseWhisperResult(result[i]);
				merged.text = [merged.text, next.text].filter(Boolean).join(" ");
				merged.words = merged.words.concat(next.words);
			}
			return merged;
		}
		var text = "";
		var words = [];
		if (typeof result === "string") text = result;
		else if (result && result.text) text = result.text;
		if (Array.isArray(result && result.chunks)) {
			if (!text) text = result.chunks.map(function (c) { return c.text || ""; }).join(" ");
			words = result.chunks
				.filter(function (c) { return c && c.text && String(c.text).trim(); })
				.map(function (c) {
					var ts = Array.isArray(c.timestamp) ? c.timestamp : [];
					return {
						text: String(c.text).trim(),
						start: typeof ts[0] === "number" ? ts[0] : -1,
						end: typeof ts[1] === "number" ? ts[1] : -1,
					};
				})
				.filter(function (w) { return w.start >= 0 && w.end >= 0 && w.end > w.start; });
		}
		try {
			console.log("[STT] raw", JSON.stringify(result).slice(0, 1500));
		} catch (_) { /* ignore */ }
		return { text: String(text || "").trim(), words: words };
	}

	async function runMainStt(audioBlob, language) {
		var pipe = await ensureMainAsr();
		// Decode the Blob into raw Float32Array samples at 16kHz mono —
		// transformers.js pipeline accepts this directly instead of a URL.
		var audioData;
		try {
			var arrBuf = await audioBlob.arrayBuffer();
			var audioCtx = new (self.AudioContext || self.webkitAudioContext)();
			var decoded = await audioCtx.decodeAudioData(arrBuf);
			// Resample to 16kHz mono (Whisper's expected sample rate)
			var targetSR = 16000;
			var offCtx = new OfflineAudioContext(1, Math.ceil(decoded.duration * targetSR), targetSR);
			var src = offCtx.createBufferSource();
			src.buffer = decoded;
			src.connect(offCtx.destination);
			src.start(0);
			var rendered = await offCtx.startRendering();
			audioData = rendered.getChannelData(0);
			audioCtx.close().catch(function(){});
		} catch (decodeErr) {
			// Fallback: try blob URL (may work in some envs)
			console.warn("[CFS STT] AudioContext decode failed, trying blob URL:", decodeErr);
			var url = URL.createObjectURL(audioBlob);
			try {
				var parsed = parseWhisperResult(
					await pipe(url, { return_timestamps: "word", chunk_length_s: 29, stride_length_s: 5 }),
				);
				return { text: parsed.text, words: parsed.words.length ? parsed.words : undefined };
			} finally {
				URL.revokeObjectURL(url);
			}
		}
		var sttMod = await import(/* @vite-ignore */ ORIGIN + "/cfs-web/stt-model.js");
		var heard = await sttMod.transcribeWords(pipe, audioData, { language: language });
		return { text: heard.text, words: heard.words.length ? heard.words : undefined, language: heard.language };
	}

	async function runMainPreload(target) {
		if (target === "tts") {
			await ensureMainKokoro();
			return { ok: true, model: "kokoro" };
		}
		if (target === "stt") {
			await ensureMainAsr();
			return { ok: true, model: global.__CFS_sttModelId };
		}
		throw new Error("Unknown preload kind");
	}

	async function runMainUnload(target) {
		if (target === "tts" || !target) {
			try {
				if (mtKokoro) await mtKokoro.dispose();
			} catch (_) {}
			mtKokoro = null;
		}
		if (target === "stt" || !target) {
			try {
				if (mtAsr && typeof mtAsr.dispose === "function") await mtAsr.dispose();
			} catch (_) {}
			mtAsr = null;
		}
		return { ok: true };
	}

	function runOnMainThread(call) {
		if (call.kind === "preload") return runMainPreload(call.target);
		if (call.kind === "unload") return runMainUnload(call.target);
		if (call.kind === "tts") return runMainTts(call.text, call.voice);
		if (call.kind === "stt") return runMainStt(call.audioBlob, call.language);
		return Promise.reject(new Error("Unknown call kind"));
	}

	/* ---------------- Public dispatch (worker-first, main-thread fallback) ---------------- */

	/**
	 * Speech-to-text runs on the page only where a graphics card runs it: a blob-URL module worker
	 * often cannot `requestAdapter()`, which would leave the card unused. Without a card the
	 * processor runs it in either place, and on the page that holds the thread for minutes at a time:
	 * a person's free Space answered nothing else while it transcribed (2026-12-26). `navigator.gpu`
	 * says nothing by itself, Chrome has it with no card too, so the adapter is asked for, once.
	 */
	var sttPlace = null;
	function sttRunsOnPage() {
		if (typeof navigator === "undefined" || !navigator.gpu) return Promise.resolve(false);
		// The artifact's Whisper (forceWasm) has only been run on its page.
		if (inClaudeArtifact()) return Promise.resolve(true);
		if (!sttPlace) {
			sttPlace = import(/* @vite-ignore */ ORIGIN + "/cfs-web/stt-model.js")
				.then(function (mod) {
					return mod.checkWebGPU();
				})
				.then(
					function (gpu) {
						return !!gpu.available;
					},
					function () {
						sttPlace = null; // the file did not load; the next call asks again
						return false;
					},
				);
		}
		return sttPlace;
	}

	function dispatch(call) {
		if (call.kind === "stt" || (call.kind === "preload" && call.target === "stt")) {
			return sttRunsOnPage().then(function (onPage) {
				return onPage ? runOnMainThread(call) : runInWorker(call);
			});
		}
		return runInWorker(call);
	}

	function runInWorker(call) {
		// If the worker is already known dead, go straight to the main thread.
		if (workerDead) return runOnMainThread(call);

		var w = getWorker();
		if (!w) {
			// The worker source is still downloading. Wait for it rather than
			// loading a second copy of the model on the main thread: two Kokoros
			// in one tab was the most common way to double the memory bill.
			if (!workerDead && workerFetchPromise) {
				return workerFetchPromise.then(
					function () {
						return runInWorker(call);
					},
					function () {
						return runOnMainThread(call);
					},
				);
			}
			return runOnMainThread(call);
		}

		return new Promise(function (resolve, reject) {
			var id = nextId++;
			var entry = { resolve: resolve, reject: reject, __call: call };
			pending.set(id, entry);

			try {
				if (call.kind === "tts") {
					w.postMessage({ type: "tts", id: id, text: call.text, voice: call.voice || "" });
				} else if (call.kind === "preload") {
					w.postMessage({ type: "preload", id: id, kind: call.target });
				} else if (call.kind === "unload") {
					w.postMessage({ type: "unload", id: id, kind: call.target });
				} else if (call.kind === "stt") {
					// Decode audio to Float32Array on the main thread (AudioContext is unavailable in workers)
					(async function () {
						try {
							if (!pending.has(id)) return;
							var arrBuf = await call.audioBlob.arrayBuffer();
							var audioCtx = new (self.AudioContext || self.webkitAudioContext)();
							var decoded = await audioCtx.decodeAudioData(arrBuf.slice(0));
							var targetSR = 16000;
							var offCtx = new OfflineAudioContext(1, Math.ceil(decoded.duration * targetSR), targetSR);
							var src = offCtx.createBufferSource();
							src.buffer = decoded;
							src.connect(offCtx.destination);
							src.start(0);
							var rendered = await offCtx.startRendering();
							var samples = rendered.getChannelData(0);
							audioCtx.close().catch(function(){});

							if (!pending.has(id)) return;
							// Transfer the raw Float32Array buffer to the worker
							var samplesBuffer = samples.buffer;
							w.postMessage(
								{ type: "stt", id: id, audioSamples: samples, sampleRate: targetSR, language: call.language || null },
								[samplesBuffer],
							);
						} catch (e) {
							pending.delete(id);
							// Main-thread decode failed — fall back entirely to main thread STT
							console.warn("[CFS AI] main-thread audio decode for worker failed, using main-thread STT:", e);
							runOnMainThread(call).then(resolve, reject);
						}
					})();
				} else {
					reject(new Error("Unknown call kind"));
				}
			} catch (e) {
				pending.delete(id);
				killWorker("postMessage failed: " + ((e && e.message) || String(e)));
				runOnMainThread(call).then(resolve, reject);
			}
		});
		// Both backends already resolve with the public shape:
		//   tts → Blob, stt → { text, words? }
		// (worker.onmessage normalises; runOnMainThread returns natively).
	}

	function callTts(text, voice) {
		return dispatch({ kind: "tts", text: text, voice: voice || "" });
	}
	function callStt(audioBlob, language) {
		return dispatch({ kind: "stt", audioBlob: audioBlob, language: language || null });
	}

	global.__CFS_preloadAi = function (kind) {
		if (kind !== "tts" && kind !== "stt") return Promise.reject(new Error("kind must be tts or stt"));
		return dispatch({ kind: "preload", target: kind });
	};

	/**
	 * Free one model. Drops the worker's instance (and the main-thread copy, if
	 * any), and terminates the worker once it holds nothing, which is the only
	 * way to be sure its wasm heap is returned. The next call recreates it.
	 */
	global.__CFS_unloadAi = function (kind) {
		var target = kind === "tts" || kind === "stt" ? kind : undefined;
		var main = runMainUnload(target);
		var viaWorker = worker && !workerDead ? dispatch({ kind: "unload", target: target }) : Promise.resolve();
		return Promise.all([main, viaWorker.catch(function () {})]).then(function () {
			if (worker && !workerHolds.tts && !workerHolds.stt && pending.size === 0) {
				try {
					worker.terminate();
				} catch (_) {}
				worker = null;
				workerReady = false;
			}
		});
	};

	global.__CFS_aiLoaded = function () {
		return {
			tts: !!mtKokoro || workerHolds.tts,
			stt: !!mtAsr || workerHolds.stt,
		};
	};

	// Start fetching the worker source now, so the first TTS call lands in the
	// worker instead of loading a main-thread copy while the fetch is in flight.
	try {
		if (typeof Worker !== "undefined") getWorker();
	} catch (_) {}

	global.__CFS_aiBackendStatus = function () {
		return {
			backend: workerDead ? "main" : worker ? "worker" : "uninitialised",
			dead: workerDead,
			ready: workerReady,
			reason: workerDeadReason,
		};
	};

	// Always register the TTS/STT hooks so the editor uses Kokoro/Whisper in any
	// context (GHL iframe, standalone, etc.) — not just crossOriginIsolated.
	global.__CFS_ttsGenerate = function (text, opts) {
		return callTts(text, opts && opts.voice);
	};
	/** opts.language: a language code ("es"), or nothing for the one Whisper hears. */
	global.__CFS_sttGenerate = function (audioBlob, opts) {
		return callStt(audioBlob, opts && opts.language);
	};
})(typeof window !== "undefined" ? window : globalThis);
