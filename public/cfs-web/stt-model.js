/**
 * Whisper STT model policy for Transformers.js (cfs-web-ai + worker).
 *
 * Word-level timestamps need cross-attentions (`*_timestamped` ONNX exports).
 * Distil-Whisper drops those. turbo_timestamped with a q8 encoder on WebGPU
 * loaded fine here but returned empty text — quantized/fp16 Whisper encoders
 * on WebGPU are a known precision trap (transformers.js#1590, #1317). The
 * working recipe is encoder fp32 + decoder q4 (transformers.js#820).
 *
 * medium.en_timestamped's fp32 encoder is 1.23GB — over the ~512MB V8 string
 * cap on Playwright CDP fulfill, and too big to pull through the app proxy.
 * small.en_timestamped is the same word-timestamp recipe at ~353MB encoder +
 * ~233MB q4 decoder, which actually loads on this worker.
 *
 * small_timestamped (multilingual) has the same layout. If it fails to load, the caller sends the job to the
 * cloud. tiny.en is not a fallback: it has no word timestamps.
 */
export const STT_TINY_REPO = "Xenova/whisper-tiny.en";
/**
 * Multilingual small (openai/whisper-small weights, timestamped export): the
 * same file layout and sizes as small.en_timestamped, and it hears every
 * language Kokoro speaks. It does not guess the language by itself in
 * transformers.js (it falls back to English), so transcribeWords below asks
 * the model which language it hears first.
 */
export const STT_SMALL_REPO = "onnx-community/whisper-small_timestamped";
/** The English-only model transcripts made before multilingual name. */
export const STT_SMALL_EN_REPO = "onnx-community/whisper-small.en_timestamped";
export const STT_WORKER_REPO = STT_SMALL_REPO;
/**
 * The Claude artifact's Whisper: base, timestamped and multilingual like small, carried in the
 * artifact itself (scripts/artifact/build.mjs). Small's 238 MiB of weights do not fit there.
 */
export const STT_ARTIFACT_REPO = "onnx-community/whisper-base_timestamped";
export const STT_WORKER_UA = "salad-headless-worker";

/** WebGPU dtype: fp32 encoder is required for a non-empty transcript. */
export const STT_WEBGPU_DTYPE = {
	encoder_model: "fp32",
	decoder_model_merged: "q4",
};

export function isCloudWorkerUserAgent(ua) {
	return typeof ua === "string" && ua.includes(STT_WORKER_UA);
}

/** True on the headless worker page even when Playwright left the Chrome UA. */
export function isCloudWorkerRuntime(ua) {
	if (isCloudWorkerUserAgent(ua)) return true;
	try {
		return typeof globalThis !== "undefined" && globalThis.__isSaladWorker === true;
	} catch {
		return false;
	}
}

function webgpuDtype() {
	return { ...STT_WEBGPU_DTYPE };
}

export function resolveSttLoadPlan({ webgpu, userAgent: _userAgent } = {}) {
	if (webgpu) {
		return { repo: STT_WORKER_REPO, device: "webgpu", dtype: webgpuDtype() };
	}
	// No hardware adapter: WASM q8 beats "WebGPU" on SwiftShader. The cloud
	// worker used to force device: "webgpu" here so a failed probe still aimed
	// at the GPU path — and then ran the fp32 encoder on CPU for 15–20× realtime.
	return { repo: STT_SMALL_REPO, device: "wasm", dtype: "q8" };
}

export function sttFallbackPlan(failed, opts = {}) {
	if (!failed) return null;
	if (failed.repo === STT_WORKER_REPO && STT_WORKER_REPO !== STT_SMALL_REPO) {
		return {
			repo: STT_SMALL_REPO,
			device: failed.device,
			dtype: failed.device === "webgpu" ? webgpuDtype() : "q8",
		};
	}
	if (failed.repo === STT_SMALL_REPO || failed.repo === STT_WORKER_REPO) {
		// tiny.en has no word timestamps. Local tabs and the cloud worker
		// both stop here so the app can run the job in the cloud.
		void opts;
		return null;
	}
	return null;
}

export function isSoftwareGpuAdapter(info) {
	const haystack = [info?.vendor, info?.architecture, info?.description]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	if (!haystack) return false;
	return (
		/swiftshader|lavapipe|llvmpipe|basic render|software/.test(haystack) ||
		info?.vendor?.toLowerCase() === "google"
	);
}

export async function checkWebGPU() {
	if (typeof navigator === "undefined" || !navigator.gpu) {
		return { available: false, reason: "WebGPU not supported" };
	}
	try {
		const adapter = await navigator.gpu.requestAdapter();
		if (!adapter) return { available: false, reason: "No GPU adapter found" };
		let info = adapter.info ?? {};
		if (
			!info.vendor &&
			!info.architecture &&
			typeof adapter.requestAdapterInfo === "function"
		) {
			try {
				info = await adapter.requestAdapterInfo();
			} catch {
				/* older Dawn */
			}
		}
		const f16 = !!adapter.features?.has("shader-f16");
		if (isSoftwareGpuAdapter(info)) {
			return {
				available: false,
				software: true,
				f16,
				adapter: info,
				reason: "software adapter",
			};
		}
		return { available: true, software: false, f16, adapter: info };
	} catch (e) {
		return { available: false, reason: (e && e.message) || String(e) };
	}
}

function dtypeLabel(dtype) {
	return dtype && typeof dtype === "object" ? JSON.stringify(dtype) : dtype;
}

/**
 * Load an ASR pipeline, walking the fallback chain. `pipelineFn` is
 * transformers.js `pipeline`. Caller configures `env` first.
 */
export async function loadAsrPipeline(pipelineFn, opts = {}) {
	// opts.forceWasm: the Claude artifact carries only the processor (q8) files, so it never asks for the graphics-card ones.
	const webgpu = opts.forceWasm ? { available: false } : await checkWebGPU();
	const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
	let plan = resolveSttLoadPlan({ userAgent: ua, webgpu: !!webgpu.available });
	// opts.repo: the model to load in place of the usual one (the Claude artifact's own).
	if (opts.repo) plan = { ...plan, repo: opts.repo };
	let lastErr;
	let lastPlan = plan;
	while (plan) {
		lastPlan = plan;
		try {
			if (typeof opts.onAttempt === "function") opts.onAttempt(plan);
			try {
				console.log("[STT] loading", plan.repo, plan.device, dtypeLabel(plan.dtype));
			} catch (_) {
				/* ignore */
			}
			const asr = await pipelineFn("automatic-speech-recognition", plan.repo, {
				device: plan.device,
				dtype: plan.dtype,
				progress_callback: opts.progress_callback,
			});
			return { asr, plan };
		} catch (e) {
			lastErr = e;
			const next = sttFallbackPlan(plan, { userAgent: ua });
			if (typeof opts.onFallback === "function") opts.onFallback(plan, e, next);
			plan = next;
		}
	}
	// Name what was tried and what it threw. ONNX Runtime's wasm can throw a bare
	// number or an Error with no message, which used to leave a bare
	// "failed to load" that no one could place.
	let thrown;
	if (lastErr instanceof Error) {
		thrown = (lastErr.message || "").trim() || `${lastErr.name || "Error"} with no message`;
	} else if (typeof lastErr === "number") {
		thrown = `error code ${lastErr}`;
	} else {
		thrown = String(lastErr).trim() || "an empty error";
	}
	const tried = lastPlan ? `${lastPlan.repo} on ${lastPlan.device}` : "no plan";
	throw new Error(`Timestamped speech model failed to load: ${thrown} (${tried})`);
}

// ── Transcribing ─────────────────────────────────────────────────────────────

/** Whisper's language names for the codes whose words are not split by spaces. */
const UNSPACED_LANGUAGES = { zh: "chinese", ja: "japanese", th: "thai", lo: "lao", my: "myanmar", yue: "chinese" };

/** A language code ("es", "pt-BR", "Spanish") as Whisper's two- or three-letter code, or null. */
export function whisperLanguageCode(value) {
	if (typeof value !== "string") return null;
	const v = value.trim().toLowerCase();
	if (!v || v === "auto") return null;
	const names = {
		english: "en", spanish: "es", french: "fr", italian: "it", portuguese: "pt", hindi: "hi",
		japanese: "ja", chinese: "zh", german: "de", russian: "ru", korean: "ko", dutch: "nl",
		arabic: "ar", turkish: "tr", polish: "pl", ukrainian: "uk", vietnamese: "vi", thai: "th",
		indonesian: "id", cantonese: "yue", mandarin: "zh",
	};
	if (names[v]) return names[v];
	const code = v.split(/[-_]/)[0];
	return /^[a-z]{2,3}$/.test(code) ? code : null;
}

/** Whisper's language tokens, in its own order (large-v3 adds yue). */
const WHISPER_LANGUAGES = (
	"en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue"
).split(" ");

/** True when the loaded model can hear more than English (its tokenizer has a Spanish token). */
function isMultilingual(asr) {
	try {
		return asr.tokenizer.encode("<|es|>", { add_special_tokens: false }).length === 1;
	} catch {
		return false;
	}
}

/**
 * The language Whisper hears in the first 30 s: one decoder step after
 * <|startoftranscript|>, the language token with the highest score. Null when
 * the model cannot tell (an English-only model, or a failure).
 */
export async function detectLanguage(asr, audio16k) {
	if (!isMultilingual(asr)) return null;
	try {
		const tok = asr.tokenizer;
		const idOf = (t) => {
			const ids = tok.encode(t, { add_special_tokens: false });
			return ids.length === 1 ? ids[0] : null;
		};
		const sot = idOf("<|startoftranscript|>");
		// The list itself, not the tokenizer's special tokens: the vendored
		// transformers.js build leaves all_special_tokens empty, which made every
		// clip "English" (and Whisper then translated it).
		const langs = WHISPER_LANGUAGES.map((code) => ({ code, id: idOf(`<|${code}|>`) })).filter((l) => l.id != null);
		if (sot == null || langs.length === 0) return null;
		const { input_features } = await asr.processor(audio16k.subarray(0, 16000 * 30));
		const Tensor = input_features.constructor;
		const out = await asr.model({
			input_features,
			decoder_input_ids: new Tensor("int64", BigInt64Array.from([BigInt(sot)]), [1, 1]),
		});
		const V = out.logits.dims[out.logits.dims.length - 1];
		const base = out.logits.data.length - V;
		let best = null;
		let bestScore = -Infinity;
		for (const l of langs) {
			const score = Number(out.logits.data[base + l.id]);
			if (score > bestScore) {
				bestScore = score;
				best = l.code;
			}
		}
		return best;
	} catch (e) {
		try {
			console.warn("[STT] language detection failed:", (e && e.message) || e);
		} catch (_) {
			/* ignore */
		}
		return null;
	}
}

/** The longest phrase, in words, that Whisper is seen to loop on. */
const LOOP_PHRASE = 8;

/** How many words up to and with `texts[last]` are one phrase of `size` words, back to back. */
function repeated(texts, last, size) {
	let n = 0;
	while (last - n - size >= 0 && texts[last - n] === texts[last - n - size]) n++;
	return n ? n + size : 0;
}

/**
 * Whisper sometimes loops on one sound at the end of a chunk ("ँँँँ…"), or on
 * a phrase. Cut a word at a run of six of the same character, and stop at the
 * sixth time the same word or phrase comes back to back.
 */
export function dropRepeatLoops(words) {
	const out = [];
	const texts = [];
	for (const w of words) {
		const text = String(w.text).replace(/(.)\1{5,}/gu, "$1");
		if (!text.trim()) continue;
		out.push({ ...w, text });
		texts.push(text);
		for (let size = 1; size <= LOOP_PHRASE; size++) {
			if (repeated(texts, texts.length - 1, size) < size * 6) continue;
			out.length -= size;
			texts.length -= size;
			break;
		}
	}
	return out;
}

/**
 * Welsh's commonest words. Whisper takes some British English for Welsh: whole minutes of clear
 * speech came back in it, going round and round, also when it was told that the speech is English.
 */
const WELSH_WORDS = new Set(
	"yn yr wedi rydw rydyn felly gweithio gwybod gwaith gweld gwrdd gyda gyfer ymweld ymlaen yma llywodraeth weinidog".split(" "),
);
/** "mae'n", "i'r", "o'r", "i'w": no English word ends like that. */
const WELSH_ENDING = /\p{L}'[nrw]$/u;
/** What keptEnglish() may not write. "Y" and "Mae" are Welsh too, but English has them as a letter and a name. */
const WELSH_TOKENS = [...WELSH_WORDS, "y", "mae"].flatMap((word) => [` ${word}`, ` ${word[0].toUpperCase()}${word.slice(1)}`]).concat("'n", "'r", "'w", "'i", "'u");

/**
 * How many of the words are not to be believed: those of a phrase that comes back to back four times
 * or more, and the Welsh ones (three at least) where the speech should be English.
 */
export function doubtfulWords(words, language) {
	const texts = words.map((w) => String(w.text).toLowerCase().replace(/\u2019/g, "'").replace(/[^\p{L}\p{M}\p{N}']+/gu, ""));
	const doubtful = new Set();
	texts.forEach((_, i) => {
		for (let size = 1; size <= LOOP_PHRASE; size++) {
			const run = repeated(texts, i, size);
			for (let k = 0; run >= Math.max(LOOP_PHRASE, size * 4) && k < run; k++) doubtful.add(i - k);
		}
	});
	const welsh = language === "en" ? texts.flatMap((text, i) => (WELSH_WORDS.has(text) || WELSH_ENDING.test(text) ? [i] : [])) : [];
	if (welsh.length >= 3) for (const i of welsh) doubtful.add(i);
	return doubtful.size;
}

/**
 * Whisper gives some words no length ("I"@2.50–2.50 "will"@2.50–2.50
 * "show"@2.50–2.70); dropping them lost words from captions. A run of them
 * shares the span of the next word that has one, in equal parts, so karaoke
 * lights each in turn. A run at the very end gets a tenth of a second each.
 */
export function spreadZeroLengthWords(words) {
	const out = words.map((w) => ({ ...w }));
	let i = 0;
	while (i < out.length) {
		if (out[i].end > out[i].start) {
			i++;
			continue;
		}
		let j = i;
		while (j < out.length && !(out[j].end > out[j].start)) j++;
		if (j < out.length) {
			const from = Math.min(out[i].start, out[j].start);
			const step = (out[j].end - from) / (j - i + 1);
			for (let k = i; k <= j; k++) {
				out[k].start = Math.round((from + step * (k - i)) * 1000) / 1000;
				out[k].end = Math.round((from + step * (k - i + 1)) * 1000) / 1000;
			}
			i = j + 1;
		} else {
			for (let k = i; k < j; k++) {
				out[k].start = Math.round((out[i].start + 0.1 * (k - i)) * 1000) / 1000;
				out[k].end = Math.round((out[k].start + 0.1) * 1000) / 1000;
			}
			i = j;
		}
	}
	return out;
}

/** A Han, kana, Thai, Lao, Myanmar or Khmer character, or CJK punctuation: scripts written without spaces. */
const UNSPACED_CHAR = /[\u3000-\u303f\uff00-\uffef\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;

function parseResult(result) {
	if (Array.isArray(result)) {
		const parts = result.map(parseResult);
		return { text: parts.map((p) => p.text).filter(Boolean).join(" "), words: parts.flatMap((p) => p.words) };
	}
	const text = typeof result === "string" ? result : (result && result.text) || "";
	const chunks = Array.isArray(result && result.chunks) ? result.chunks : [];
	const words = [];
	for (const c of chunks) {
		if (!c || !c.text || !String(c.text).trim()) continue;
		const raw = String(c.text);
		const ts = Array.isArray(c.timestamp) ? c.timestamp : [];
		const w = {
			text: raw.trim(),
			start: typeof ts[0] === "number" ? ts[0] : -1,
			end: typeof ts[1] === "number" ? ts[1] : -1,
		};
		if (!(w.start >= 0 && w.end >= 0 && w.end >= w.start)) continue;
		// Split by token in Chinese or Japanese, an English word comes in pieces
		// ("Cont" "ent" "Re" "wards"); a piece with no space before it, between
		// two that are not Chinese or Japanese, is the rest of the word before.
		const prev = words[words.length - 1];
		// Japanese output has no spaces at all, so a capital after a small letter
		// starts a word too ("Content" "Rewards", not "ContentRewards").
		const camel = /[a-z]$/.test(prev?.text ?? "") && /^[A-Z]/.test(w.text);
		if (prev && !/^\s/.test(raw) && !camel && !UNSPACED_CHAR.test(prev.text.slice(-1)) && !UNSPACED_CHAR.test(w.text[0])) {
			prev.text += w.text;
			prev.end = Math.max(prev.end, w.end);
			continue;
		}
		words.push(w);
	}
	// "aujourd" + "'hui": a piece that starts with an apostrophe is the end of the word before it.
	const joined = [];
	for (const w of words) {
		const prev = joined[joined.length - 1];
		if (prev && /^['\u2019]/.test(w.text)) {
			prev.text += w.text;
			prev.end = Math.max(prev.end, w.end);
		} else joined.push(w);
	}
	return { text: String(text || "").trim() || joined.map((w) => w.text).join(" "), words: spreadZeroLengthWords(joined) };
}

/**
 * Said to come just before the audio when it is heard a second time. One that sounds like the start
 * of a talk had Whisper make up a talk over noise; a Chinese one like this it only said over and over.
 */
const ENGLISH_CUE = "This is a recording in English, and all of it is in English.";

/**
 * The same Whisper, kept in English: told that the cue was said just before the audio (its
 * <|startofprev|>), and not let write Welsh, for the cue alone did not hold every voice.
 * `asr` itself stays as it is: another hearing may be under way.
 */
function keptEnglish(asr) {
	const encode = (text) => asr.tokenizer.encode(text, { add_special_tokens: false });
	const before = [...encode("<|startofprev|>"), ...encode(` ${ENGLISH_CUE}`)];
	const { generate, _extract_token_timestamps: timeTokens } = asr.model;
	const model = Object.create(asr.model, {
		generate: {
			value(options) {
				const start = this._retrieve_init_tokens(this._prepare_generation_config(null, options));
				return generate.call(this, { ...options, decoder_input_ids: [...before, ...start], bad_words_ids: WELSH_TOKENS.map(encode) });
			},
		},
		_extract_token_timestamps: {
			// It takes the cue for words it heard: off again before they are timed.
			value(out, ...rest) {
				out.sequences = out.sequences.slice(null, [before.length, null]);
				// The first step read the cue and the start tokens at once; each later step one new token.
				const [first, ...steps] = out.cross_attentions;
				out.cross_attentions = [first.map((layer) => layer.slice(null, null, [before.length, null], null)), ...steps];
				return timeTokens.call(this, out, ...rest);
			},
		},
	});
	const pipeline = Object.create(asr, { model: { value: model } });
	return (...args) => asr._call.apply(pipeline, args);
}

/** One hearing of the audio in one language, by `asr` or by keptEnglish(asr). */
async function hear(asr, audio16k, language, multilingual, listen = asr) {
	const tok = asr.tokenizer;
	const combine = tok.combineTokensIntoWords;
	if (multilingual && typeof combine === "function") {
		// transformers.js reads the language for word splitting from the output
		// tokens, which carry none when the language is forced: Chinese came back
		// as one "word" per sentence. Tell it the language we asked for.
		const unspaced = UNSPACED_LANGUAGES[language];
		tok.combineTokensIntoWords = function (tokens, lang, ...rest) {
			return combine.call(this, tokens, lang ?? unspaced ?? "english", ...rest);
		};
	}
	const lang = multilingual ? { language, task: "transcribe" } : {};
	try {
		const parsed = parseResult(
			await listen(audio16k, { return_timestamps: "word", chunk_length_s: 29, stride_length_s: 5, sampling_rate: 16000, ...lang }),
		);
		if (parsed.words.length) return parsed;
		try {
			return parseResult(await listen(audio16k, { return_timestamps: "word", sampling_rate: 16000, ...lang }));
		} catch (_) {
			return parsed;
		}
	} finally {
		if (multilingual && typeof combine === "function") tok.combineTokensIntoWords = combine;
	}
}

/**
 * Word timestamps for 16 kHz mono samples, in the language asked or the one
 * Whisper hears. Chinese, Japanese and Thai words come one per character or
 * token (they have no spaces to split on); the result's `language` says which
 * was used, so the caption builder knows not to join them with spaces.
 *
 * English that comes back in Welsh or in a loop is heard once more in English,
 * and the better hearing stays. What Whisper guessed was Welsh is first heard as
 * plain English: kept in English by the cue, it can leave whole sentences out.
 */
export async function transcribeWords(asr, audio16k, opts = {}) {
	const multilingual = isMultilingual(asr);
	let language = multilingual ? whisperLanguageCode(opts.language) : "en";
	if (multilingual && !language) language = (await detectLanguage(asr, audio16k)) || "en";
	let heard = await hear(asr, audio16k, language, multilingual);
	// Nothing in the app asks for Welsh: it is Whisper's guess, from this piece or an earlier one.
	const english = multilingual && (language === "en" || language === "cy");
	let doubt = english ? doubtfulWords(heard.words, language) : 0;
	for (const cued of language === "cy" ? [false, true] : [true]) {
		if (doubt === 0) break;
		try {
			const again = await hear(asr, audio16k, "en", true, cued ? keptEnglish(asr) : asr);
			// Over music or silence it may hand the cue back: that is no hearing.
			const echo = again.text.includes("This is a recording in English");
			const still = doubtfulWords(again.words, "en");
			if (again.words.length && !echo && still < doubt) {
				heard = again;
				doubt = still;
				language = "en";
			}
		} catch (e) {
			console.warn("[STT] could not hear a doubtful piece again:", (e && e.message) || e);
		}
	}
	return { text: heard.text, words: dropRepeatLoops(heard.words), language };
}
