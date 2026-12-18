/** Word list the app stores. Times are seconds. Multilingual since 2026-11-24 (small.en before). */
export const TRANSCRIBE_MODEL_ID = "Systran/faster-whisper-small";

/** Same window the in-browser transcriber uses. Shorter audio stays one piece. */
export const CHUNK_SEC = 60;
export const CHUNK_OVERLAP_SEC = 10;

/**
 * Time slices for one wav. A file that is one chunk or shorter is a single
 * slice covering the whole duration, so it is not cut.
 */
export function chunkPlan(durationSec) {
	const duration = Number(durationSec);
	if (!Number.isFinite(duration) || duration <= 0) {
		return [{ startSec: 0, seconds: 0 }];
	}
	if (duration <= CHUNK_SEC) return [{ startSec: 0, seconds: duration }];
	const stride = CHUNK_SEC - CHUNK_OVERLAP_SEC;
	const chunks = [];
	for (let start = 0; start < duration - 0.05; start += stride) {
		const seconds = Math.min(CHUNK_SEC, duration - start);
		chunks.push({ startSec: start, seconds });
		if (start + seconds >= duration - 0.05) break;
	}
	return chunks;
}

export function filterWords(words) {
	const out = [];
	for (const w of words ?? []) {
		const text = String(w?.text ?? w?.word ?? "").trim();
		const start = Number(w?.start);
		const end = Number(w?.end);
		if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
		if (!(end > start)) continue;
		out.push({ text, start, end });
	}
	return out;
}

/**
 * The language a job asks for, as Whisper's code ("pt-BR" is "pt"), or null:
 * Whisper then names the language it hears.
 */
export function languageOf(value) {
	const lang = String(value ?? "").trim().toLowerCase();
	return /^[a-z]{2,3}([-_][a-z]{2,4})?$/.test(lang) ? lang.split(/[-_]/)[0] : null;
}

/**
 * Scripts written without spaces between words (Han, kana, Thai, Lao, Khmer,
 * Myanmar and their punctuation). Same set as
 * packages/actioneditor-core/src/text/caption-layout.ts, which this image cannot import.
 */
const UNSPACED = /[\u3000-\u303f\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;

/** Words as one line of text: no space next to Chinese, Japanese or Thai. */
export function joinWords(texts) {
	let out = "";
	for (const raw of texts) {
		const t = String(raw ?? "").trim();
		if (!t) continue;
		const last = Array.from(out).pop() ?? "";
		const spaced = out && !(UNSPACED.test(last) || UNSPACED.test(Array.from(t)[0]));
		out += spaced ? ` ${t}` : t;
	}
	return out;
}

/**
 * A document with no language heard (no speech) says English.
 * @param {unknown} words
 * @param {number | null} [durationSec]
 * @param {string | null} [language]
 */
export function transcriptDocument(words, durationSec, language = null) {
	const list = filterWords(words);
	return {
		model: TRANSCRIBE_MODEL_ID,
		language: languageOf(language) ?? "en",
		text: joinWords(list.map((w) => w.text)),
		words: list,
		duration_sec:
			typeof durationSec === "number" && Number.isFinite(durationSec)
				? durationSec
				: list.length
					? list[list.length - 1].end
					: null,
		version: 1,
	};
}

/**
 * Same overlap rule as lib/transcript/browser mergeTranscriptParts:
 * offset each part into global seconds and drop a word already covered
 * by the previous part (0.15s tolerance). The earlier part wins.
 * @param {any[]} parts
 * @param {number | null} [totalDurationSec]
 * @param {string | null} [language] Whisper code; null when none was heard.
 */
export function mergeParts(parts, totalDurationSec, language = null) {
	const words = [];
	let coveredUntil = -Infinity;
	for (const part of parts) {
		const startSec = Number(part.startSec) || 0;
		for (const w of filterWords(part.words)) {
			const gStart = w.start + startSec;
			const gEnd = w.end + startSec;
			if (gStart < coveredUntil - 0.15) continue;
			words.push({ text: w.text, start: gStart, end: gEnd });
			if (gEnd > coveredUntil) coveredUntil = gEnd;
		}
	}
	const duration =
		typeof totalDurationSec === "number" && Number.isFinite(totalDurationSec)
			? totalDurationSec
			: words.length
				? words[words.length - 1].end
				: null;
	return transcriptDocument(words, duration, language);
}

/**
 * Round-robin open transcriptions. The user who just had a chunk goes to the
 * back, so a 7-chunk file and a 3-chunk file alternate until the short one
 * is finished.
 */
export function pickNextSession(sessions, lastUserId) {
	if (!sessions?.length) return null;
	const idx = sessions.findIndex((s) => s.userId === lastUserId);
	if (idx === -1) return sessions[0];
	return sessions[(idx + 1) % sessions.length];
}

/** While a file runs, the merged transcript goes out at most this often; each chunk's own words go out every time. */
export const BODY_SAVE_EVERY_MS = 5 * 60_000;

/**
 * Job payload for one save. Chunk counts always go out so the queue can
 * show the task list. `chunk` is the slice just finished, on its own clock
 * with its start in source seconds: the app saves it as one small row
 * (transcribe_chunks) and resumes from those rows. The merged transcript
 * goes out only when `withBody` and it has words, so opening a job does not
 * replace a transcript already stored and a long file does not rewrite its
 * whole transcript on every chunk.
 */
export function chunkSaveResult(merged, chunksDone, chunksTotal, opts = {}) {
	const result = { chunksDone, chunksTotal };
	if (opts.chunk) {
		result.chunk = {
			index: opts.chunk.index,
			startSec: Number(opts.chunk.startSec) || 0,
			words: filterWords(opts.chunk.words),
			...(opts.chunk.language ? { language: opts.chunk.language } : {}),
		};
	}
	const words = Array.isArray(merged?.words) ? merged.words : [];
	if (opts.withBody !== false && words.length > 0) result.transcript = merged;
	return result;
}

export function previewResult(doc) {
	const text = doc?.text ?? "";
	return {
		ok: true,
		wordCount: Array.isArray(doc?.words) ? doc.words.length : 0,
		durationSec: doc?.duration_sec ?? null,
		textPreview: String(text).slice(0, 500),
	};
}

/**
 * One GPU, several open transcriptions. A session asks for a turn before
 * each chunk and gives it back after; the next turn goes to the session
 * pickNextSession names, so a 7-chunk file and a 3-chunk file alternate
 * instead of the first one holding the card to the end.
 */
export function createTurnTaker(pick = pickNextSession) {
	/** @type {Array<{ session: object, resolve: () => void }>} */
	const waiting = [];
	let busy = false;
	let lastUserId = null;
	function dispatch() {
		if (busy || waiting.length === 0) return;
		const session = pick(
			waiting.map((w) => w.session),
			lastUserId,
		);
		const index = Math.max(
			0,
			waiting.findIndex((w) => w.session === session),
		);
		const [next] = waiting.splice(index, 1);
		busy = true;
		lastUserId = next.session.userId ?? null;
		next.resolve();
	}
	return {
		take(session) {
			return new Promise((resolve) => {
				waiting.push({ session, resolve });
				dispatch();
			});
		},
		release() {
			busy = false;
			dispatch();
		},
		get busy() {
			return busy;
		},
		get waitingCount() {
			return waiting.length;
		},
	};
}

export function instanceIdFromEnv(env = process.env) {
	if (env.WORKER_INSTANCE_ID) return env.WORKER_INSTANCE_ID;
	if (env.SALAD_MACHINE_ID) return `salad-transcribe-${env.SALAD_MACHINE_ID}`;
	return "salad-transcribe-local";
}

function partsOf(args) {
	const parts = Array.isArray(args?.parts) ? args.parts : null;
	if (!parts || parts.length < 2) return null;
	return parts.map((p) => ({
		url: String(p?.url ?? ""),
		startSec: Number(p?.startSec) || 0,
	}));
}

/**
 * The files a job names, checked before anything is written to disk: every
 * url absolute and http(s), so a bad job fails before a temp dir exists.
 */
export function sourcesOf(args) {
	const parts = partsOf(args ?? {});
	const sources = parts ?? [{ url: String(args?.url ?? ""), startSec: 0 }];
	for (const s of sources) {
		if (!s.url) throw new Error("url is required");
		let parsed;
		try {
			parsed = new URL(s.url);
		} catch {
			throw new Error(`url is not absolute: ${s.url.slice(0, 80)}`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`url must be http(s): ${parsed.protocol}`);
		}
	}
	return sources;
}
