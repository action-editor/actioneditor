/**
 * headtts-bridge.ts — In-browser TTS + viseme timeline for avatar / talking-object
 * lip-sync (Feature 4 / 4b).
 *
 * Preferred path: HeadTTS (`@met4citizen/headtts`, in-browser Kokoro timestamped,
 * WebGPU→WASM) which returns word + viseme timings directly.
 *
 * Fallback path (no extra dependency required): reuse the existing Kokoro TTS for
 * audio + Whisper STT for word timings, then derive an Oculus viseme timeline
 * heuristically from the spoken text. This keeps lip-sync working everywhere and
 * means HeadTTS is a progressive enhancement, not a hard requirement.
 */

import {
	generateTTS,
	generateSTT,
	ensureSTTLoaded,
	ensureTTSLoaded,
} from "../editor/service-bridge";
import { isClonedVoiceId } from "../tts/cloned-voice-ids";
import type { VisemeKeyframe } from "../editor/extensions";

/** The 15 Oculus visemes used for lip-sync (subset that matters for mouths). */
export const OCULUS_VISEMES = [
	"sil",
	"PP",
	"FF",
	"TH",
	"DD",
	"kk",
	"CH",
	"SS",
	"nn",
	"RR",
	"aa",
	"E",
	"I",
	"O",
	"U",
] as const;

export type OculusViseme = (typeof OCULUS_VISEMES)[number];

export interface HeadTTSResult {
	audioBlob: Blob;
	duration: number;
	/** Spoken words in order. */
	words: string[];
	/** Per-word start times (seconds). */
	wtimes: number[];
	/** Per-word durations (seconds). */
	wdurations: number[];
	/** Viseme timeline (compact, for persistence + driving the mouth). */
	visemes: VisemeKeyframe[];
}

export interface HeadTTSOptions {
	voiceId?: string;
	speed?: number;
	/** Chatterbox clone expressiveness (0–1.5). Ignored for Kokoro. */
	exaggeration?: number;
	/** Provide pre-computed word timings (Feature D — bring-your-own-voice). */
	wordTimings?: Array<{ text: string; start: number; end: number }>;
	/** When wordTimings provided, also pass the audio so we skip TTS. */
	audioBlob?: Blob;
}

// ─── HeadTTS (optional) ───────────────────────────────────────────────────────

let headttsModule: unknown | null | undefined;

async function tryLoadHeadTTS(): Promise<unknown | null> {
	if (headttsModule !== undefined) return headttsModule;
	// The package is installed for its English dictionary and language module
	// (lib/speech-g2p), not as a speech engine: in Node the import would now
	// resolve, so keep it off there as it was before the package was added.
	// In a browser the bare specifier still does not resolve.
	if (typeof window === "undefined") {
		headttsModule = null;
		return null;
	}
	try {
		// Optional dependency — only present when installed/enabled.
		// @ts-ignore optional peer dependency — may not be installed.
		headttsModule = await import(/* webpackIgnore: true */ "@met4citizen/headtts");
	} catch {
		headttsModule = null;
	}
	return headttsModule;
}

// ─── Heuristic viseme derivation ──────────────────────────────────────────────

/** Map a lowercase grapheme cluster to an Oculus viseme. */
function letterToViseme(ch: string): OculusViseme {
	switch (ch) {
		case "a":
			return "aa";
		case "e":
			return "E";
		case "i":
		case "y":
			return "I";
		case "o":
			return "O";
		case "u":
		case "w":
			return "U";
		case "m":
		case "b":
		case "p":
			return "PP";
		case "f":
		case "v":
			return "FF";
		case "d":
		case "t":
		case "l":
			return "DD";
		case "n":
			return "nn";
		case "k":
		case "g":
		case "c":
		case "q":
			return "kk";
		case "j":
			return "CH";
		case "s":
		case "z":
		case "x":
			return "SS";
		case "r":
			return "RR";
		default:
			return "sil";
	}
}

/** Produce a viseme sequence for a single word (merged consecutive duplicates). */
function wordToVisemes(word: string): OculusViseme[] {
	const w = word.toLowerCase().replace(/[^a-z]/g, "");
	if (!w) return ["sil"];
	const out: OculusViseme[] = [];
	for (let i = 0; i < w.length; i++) {
		// Digraphs.
		const two = w.slice(i, i + 2);
		let v: OculusViseme;
		if (two === "th") {
			v = "TH";
			i++;
		} else if (two === "ch" || two === "sh") {
			v = "CH";
			i++;
		} else {
			v = letterToViseme(w[i]);
		}
		if (out.length === 0 || out[out.length - 1] !== v) out.push(v);
	}
	return out.length ? out : ["sil"];
}

/** Build a viseme timeline from word timings by spreading visemes per word. */
export function visemesFromWordTimings(
	words: Array<{ text: string; start: number; end: number }>,
): VisemeKeyframe[] {
	const frames: VisemeKeyframe[] = [];
	let prevEnd = 0;
	for (const w of words) {
		// Insert a short silence in gaps between words.
		if (w.start - prevEnd > 0.08) {
			frames.push({ v: "sil", t: prevEnd, d: w.start - prevEnd });
		}
		const vis = wordToVisemes(w.text);
		const dur = Math.max(0.04, w.end - w.start);
		const per = dur / vis.length;
		for (let i = 0; i < vis.length; i++) {
			frames.push({ v: vis[i], t: w.start + i * per, d: per });
		}
		prevEnd = w.end;
	}
	if (frames.length === 0) frames.push({ v: "sil", t: 0, d: 0.1 });
	return frames;
}

/** Evenly distribute words across a duration when no STT timings exist. */
function evenWordTimings(text: string, duration: number) {
	const words = text.split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const per = duration / words.length;
	return words.map((t, i) => ({ text: t, start: i * per, end: (i + 1) * per }));
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate narration audio + a viseme timeline for `text`. Uses HeadTTS when
 * available; otherwise Kokoro TTS + Whisper STT + heuristic visemes. When
 * `wordTimings`/`audioBlob` are supplied (bring-your-own-voice), TTS is skipped.
 */
export async function generateSpeechWithVisemes(
	text: string,
	options: HeadTTSOptions = {},
): Promise<HeadTTSResult> {
	// Bring-your-own-voice path (Feature D).
	if (options.wordTimings && options.audioBlob) {
		const words = options.wordTimings;
		const duration = words.length ? words[words.length - 1].end : 0;
		return {
			audioBlob: options.audioBlob,
			duration,
			words: words.map((w) => w.text),
			wtimes: words.map((w) => w.start),
			wdurations: words.map((w) => w.end - w.start),
			visemes: visemesFromWordTimings(words),
		};
	}

	const usingClone = isClonedVoiceId(options.voiceId);

	// Try HeadTTS first (best quality + native viseme timings). Skip for
	// Chatterbox clones — HeadTTS only understands Kokoro voice ids.
	if (!usingClone) {
		const head = await tryLoadHeadTTS();
		if (head && typeof (head as { synthesize?: unknown }).synthesize === "function") {
			try {
				const result = await (head as {
					synthesize: (t: string, o: unknown) => Promise<{
						audio: Blob;
						words: string[];
						wtimes: number[];
						wdurations: number[];
						visemes: string[];
						vtimes: number[];
						vdurations: number[];
					}>;
				}).synthesize(text, { voice: options.voiceId, speed: options.speed });
				const visemes: VisemeKeyframe[] = (result.visemes || []).map((v, i) => ({
					v,
					t: (result.vtimes?.[i] ?? 0) / 1000,
					d: (result.vdurations?.[i] ?? 0) / 1000,
				}));
				return {
					audioBlob: result.audio,
					duration: result.wtimes?.length
						? (result.wtimes[result.wtimes.length - 1] + (result.wdurations?.[result.wdurations.length - 1] ?? 0)) / 1000
						: 0,
					words: result.words || [],
					wtimes: (result.wtimes || []).map((t) => t / 1000),
					wdurations: (result.wdurations || []).map((d) => d / 1000),
					visemes,
				};
			} catch (err) {
				console.warn("[headtts-bridge] HeadTTS failed; using Kokoro+STT fallback:", err);
			}
		}
	}

	// Kokoro or Chatterbox clone via generateTTS router.
	if (!usingClone) {
		await ensureTTSLoaded();
	}
	const tts = await generateTTS(text, {
		voiceId: options.voiceId,
		speed: options.speed,
		exaggeration: options.exaggeration,
	});

	// Whisper STT for word timings (best-effort).
	let words: Array<{ text: string; start: number; end: number }> = [];
	try {
		await ensureSTTLoaded();
		// Only a Whisper that is here already: a timing pass asks for no download.
		const { sttLanguageForVoice } = await import("../transcript/stt-model");
		const stt = await generateSTT(tts.blob, { download: "never", language: sttLanguageForVoice(options.voiceId) });
		words = (stt.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end }));
	} catch {
		/* no STT — even distribution */
	}
	if (words.length === 0) words = evenWordTimings(text, tts.duration);

	return {
		audioBlob: tts.blob,
		duration: tts.duration,
		words: words.map((w) => w.text),
		wtimes: words.map((w) => w.start),
		wdurations: words.map((w) => w.end - w.start),
		visemes: visemesFromWordTimings(words),
	};
}

/** Resolve the active viseme at a given time (seconds). */
export function visemeAtTime(visemes: VisemeKeyframe[], time: number): string {
	let active = "sil";
	for (const f of visemes) {
		if (time >= f.t && time < f.t + f.d) return f.v;
		if (time >= f.t) active = f.v;
		else break;
	}
	return active;
}

// ─── Feature B: shared caption timing source ──────────────────────────────────

/**
 * Convert a {@link HeadTTSResult}'s word timings into subtitle word inputs
 * (`{ text, start, end }`) so avatar/talking-object modes get karaoke captions
 * from the SAME timing source that drives the mouth — no second STT pass.
 */
export function headttsWordsToSubtitleInputs(
	speech: HeadTTSResult,
): Array<{ text: string; start: number; end: number }> {
	const out: Array<{ text: string; start: number; end: number }> = [];
	for (let i = 0; i < speech.words.length; i++) {
		const start = speech.wtimes[i] ?? (i > 0 ? out[i - 1].end : 0);
		const dur = speech.wdurations[i] ?? 0.25;
		out.push({ text: speech.words[i], start, end: start + Math.max(0.05, dur) });
	}
	return out;
}

// ─── Feature D: bring-your-own-voice (STT word timings, no TTS) ────────────────

/**
 * Derive word timings from uploaded narration audio via the existing Whisper STT
 * service, so a user-provided voice clip can drive avatar/talking-object/
 * character lip-sync (pass the result into {@link generateSpeechWithVisemes} as
 * `wordTimings` + `audioBlob`). Returns null when STT is unavailable.
 */
export async function deriveWordTimingsFromAudio(
	audioBlob: Blob,
): Promise<Array<{ text: string; start: number; end: number }> | null> {
	try {
		const { ensureSTTLoaded, generateSTT } = await import("../editor/service-bridge");
		await ensureSTTLoaded();
		// Only a Whisper that is here already: a timing pass asks for no download.
		const stt = await generateSTT(audioBlob, { download: "never" });
		const words = (stt.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end }));
		return words.length > 0 ? words : null;
	} catch (err) {
		console.warn("[headtts-bridge] STT word timing derivation failed:", err);
		return null;
	}
}
