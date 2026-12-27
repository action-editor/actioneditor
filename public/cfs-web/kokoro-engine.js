/**
 * Kokoro-82M speech for the browser, shared by the speech worker
 * (cfs-web-ai-worker.js) and its main-thread fallback (cfs-web-ai.js).
 *
 * Runs the ONNX model through transformers.js directly instead of kokoro-js:
 * kokoro-js turns text into phonemes with eSpeak NG (GPL-3.0, compiled to
 * wasm) and only for English, so every other voice silently became af_heart.
 * Phonemes come from /generated/speech-g2p/speech-g2p.js (lib/speech-g2p:
 * misaki's lexicons and rules for American and British English, pinyin-pro
 * for Mandarin, kuromoji for Japanese, spelling rules for Spanish,
 * Italian, Brazilian Portuguese, Hindi and French), so every Kokoro voice
 * speaks its own language.
 *
 * Model, tokenizer and voice files are the ones kokoro-js fetched, from the
 * same urls and caches, so a browser that already has them downloads nothing.
 */

const REPO = "onnx-community/Kokoro-82M-v1.0-ONNX";
const VOICE_URL = (voice) => `https://huggingface.co/${REPO}/resolve/main/voices/${voice}.bin`;
const VOICE_CACHE = "kokoro-voices";
const SAMPLE_RATE = 24000;
const STYLE_DIM = 256;
/** The model reads at most 510 tokens; leave room for the two pad tokens. */
const MAX_TOKENS = 500;

export const DEFAULT_VOICE = "af_heart";

/** Kokoro v1.0's voices, by language code (the id's first letter). */
export const KOKORO_VOICE_IDS = [
	"af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
	"am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck", "am_santa",
	"bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
	"jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo",
	"zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
	"ef_dora", "em_alex", "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
	"if_sara", "im_nicola", "pf_dora", "pm_alex", "pm_santa",
];

/**
 * @param {{ origin: string, assets?: string, wasmPaths: string | { mjs: string, wasm: string }, onProgress?: (ev: unknown) => void }} opts
 *   `assets`: where Transformers.js and the speech dictionaries are when that is not `origin`.
 *   The pronunciation rules are this app's own code, so they come from `origin` with it: a stored
 *   copy stays in browsers for a year, and a fix to them would reach nobody who has used a voice.
 */
export function createKokoroEngine(opts) {
	const origin = opts.origin;
	const assets = opts.assets || origin;
	let loaded = null;
	let g2p = null;
	const voices = new Map();

	function loadG2P() {
		g2p ??= import(`${origin}/generated/speech-g2p/speech-g2p.js`).then((mod) => ({
			mod,
			phonemizer: mod.createBrowserPhonemizer(`${assets}/generated/speech-g2p/`),
		}));
		g2p.catch(() => {
			g2p = null;
		});
		return g2p;
	}

	async function load() {
		if (loaded) return loaded;
		loaded = (async () => {
			const tf = await import(`${assets}/lib/transformers/transformers.min.js`);
			const { env, AutoTokenizer, StyleTextToSpeech2Model } = tf;
			if (!StyleTextToSpeech2Model) throw new Error("transformers.min.js has no StyleTextToSpeech2Model");
			if (env) {
				env.allowLocalModels = false;
				env.useBrowserCache = true;
				env.useWasmCache = true;
				// Single-threaded ORT: the threaded build's pthread workers can
				// stall forever under COEP credentialless.
				if (env.backends?.onnx?.wasm) {
					env.backends.onnx.wasm.wasmPaths = opts.wasmPaths;
					env.backends.onnx.wasm.numThreads = 1;
					env.backends.onnx.wasm.proxy = false;
				}
			}
			const progress_callback = (e) => opts.onProgress?.(e);
			const [tokenizer, model] = await Promise.all([
				AutoTokenizer.from_pretrained(REPO, { progress_callback }),
				StyleTextToSpeech2Model.from_pretrained(REPO, { dtype: "q8", device: "wasm", progress_callback }),
				loadG2P(),
			]);
			return { tf, tokenizer, model };
		})();
		loaded.catch(() => {
			loaded = null;
		});
		return loaded;
	}

	async function voiceData(voice) {
		let p = voices.get(voice);
		if (!p) {
			p = (async () => {
				const url = VOICE_URL(voice);
				let cache = null;
				try {
					cache = await caches.open(VOICE_CACHE);
					const hit = await cache.match(url);
					if (hit) return new Float32Array(await hit.arrayBuffer());
				} catch (_) {
					/* no Cache Storage here (opaque origin): fetch every time */
				}
				const res = await fetch(url);
				if (!res.ok) throw new Error(`Kokoro voice ${voice}: HTTP ${res.status}`);
				const buf = await res.arrayBuffer();
				try {
					await cache?.put(url, new Response(buf, { headers: res.headers }));
				} catch (_) {}
				return new Float32Array(buf);
			})();
			p.catch(() => voices.delete(voice));
			voices.set(voice, p);
		}
		return p;
	}

	/**
	 * Phoneme text in pieces the model reads whole: sentences packed together
	 * up to MAX_TOKENS; a longer sentence splits at commas, then spaces.
	 */
	function chunks(phonemes, countTokens) {
		const units = [];
		const SPLIT = [/(?<=[,;:—])\s+/, /\s+/];
		const explode = (piece, level) => {
			if (countTokens(piece) <= MAX_TOKENS) {
				units.push(piece);
				return;
			}
			const re = SPLIT[level];
			if (!re) {
				// One unbroken run longer than the model reads: cut it.
				for (let i = 0; i < piece.length; i += MAX_TOKENS) units.push(piece.slice(i, i + MAX_TOKENS));
				return;
			}
			const parts = piece.split(re).filter(Boolean);
			if (parts.length < 2) explode(piece, level + 1);
			else for (const part of parts) explode(part, level + 1);
		};
		for (const sentence of phonemes.match(/[^.!?…]+[.!?…]+["”»)]*|[^.!?…]+$/g) || [phonemes]) {
			if (sentence.trim()) explode(sentence.trim(), 0);
		}
		const out = [];
		let cur = "";
		for (const u of units) {
			const next = cur ? `${cur} ${u}` : u;
			if (cur && countTokens(next) > MAX_TOKENS) {
				out.push(cur);
				cur = u;
			} else cur = next;
		}
		if (cur) out.push(cur);
		return out;
	}

	/**
	 * @param {string} text
	 * @param {string} voice Kokoro voice id (af_heart, zf_xiaobei, jf_alpha…)
	 * @param {number} [speed]
	 * @returns {Promise<Blob>} 24 kHz mono WAV
	 */
	async function generate(text, voice, speed = 1) {
		const t = String(text || "").trim();
		if (!t) throw new Error("No text");
		const id = String(voice || DEFAULT_VOICE);
		if (!KOKORO_VOICE_IDS.includes(id)) throw new Error(`Unknown Kokoro voice "${id}"`);
		const [{ tf, tokenizer, model }, { mod, phonemizer }] = await Promise.all([load(), loadG2P()]);
		const lang = mod.voiceLanguage(id);
		if (!lang) throw new Error(`No pronunciation rules for the Kokoro voice "${id}"`);
		const [phonemes, style] = await Promise.all([phonemizer.phonemize(t, lang), voiceData(id)]);
		const countTokens = (s) => tokenizer(s, { truncation: false }).input_ids.dims.at(-1);
		const audio = [];
		for (const piece of chunks(phonemes, countTokens)) {
			const { input_ids } = tokenizer(piece, { truncation: true });
			const n = Math.min(Math.max(input_ids.dims.at(-1) - 2, 0), 509);
			const s = style.slice(n * STYLE_DIM, (n + 1) * STYLE_DIM);
			const { waveform } = await model({
				input_ids,
				style: new tf.Tensor("float32", s, [1, STYLE_DIM]),
				speed: new tf.Tensor("float32", [speed], [1]),
			});
			audio.push(waveform.data);
		}
		const total = audio.reduce((a, b) => a + b.length, 0);
		const joined = new Float32Array(total);
		let at = 0;
		for (const a of audio) {
			joined.set(a, at);
			at += a.length;
		}
		return new tf.RawAudio(joined, SAMPLE_RATE).toBlob();
	}

	async function dispose() {
		const l = loaded;
		loaded = null;
		voices.clear();
		if (!l) return;
		try {
			const { model } = await l;
			await model?.dispose?.();
		} catch (_) {}
	}

	return { load, generate, dispose, phonemize: async (text, voice) => {
		const { mod, phonemizer } = await loadG2P();
		const lang = mod.voiceLanguage(voice);
		if (!lang) throw new Error(`No phonemizer for voice ${voice}`);
		return phonemizer.phonemize(text, lang);
	} };
}
