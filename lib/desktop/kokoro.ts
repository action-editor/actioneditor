/**
 * Kokoro-82M without eSpeak, for the desktop app's main process (the job
 * host's interview voices, desktop/src/kokoro-host.ts). The same model, voices
 * and phonemes as the editor's speech worker (public/cfs-web/kokoro-engine.js):
 * phonemes from lib/speech-g2p, the onnx-community model's tokenizer (one id
 * per phoneme character, `$` around the line), and the style row the voice file
 * holds for the line's length.
 *
 * The boxes speak through tts-synth.py with kokoro_onnx, whose phonemizer is
 * eSpeak NG (GPL-3.0): not in the app.
 *
 * Pure: no Node, no Electron, no ONNX runtime.
 */

export const KOKORO_REPO = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_MODEL_URL = `https://huggingface.co/${KOKORO_REPO}/resolve/main/onnx/model_quantized.onnx`;
export const KOKORO_TOKENIZER_URL = `https://huggingface.co/${KOKORO_REPO}/resolve/main/tokenizer.json`;
export const kokoroVoiceUrl = (voice: string) => `https://huggingface.co/${KOKORO_REPO}/resolve/main/voices/${voice}.bin`;
export const KOKORO_SAMPLE_RATE = 24000;
export const KOKORO_STYLE_DIM = 256;
/** The model reads at most 510 tokens; room for the two pad tokens (kokoro-engine.js). */
export const KOKORO_MAX_TOKENS = 500;

/** tokenizer.json's vocabulary: phoneme character → id. */
export function kokoroVocab(tokenizerJson: unknown): Map<string, number> {
	const vocab = (tokenizerJson as { model?: { vocab?: Record<string, number> } })?.model?.vocab;
	if (!vocab || typeof vocab !== "object") throw new Error("Kokoro's tokenizer.json has no vocabulary");
	return new Map(Object.entries(vocab));
}

/**
 * Ids as the tokenizer gives them: its normalizer drops every character not in
 * the vocabulary, it splits per character, and wraps the line in `$` (id 0).
 */
export function kokoroIds(vocab: ReadonlyMap<string, number>, phonemes: string): number[] {
	const pad = vocab.get("$") ?? 0;
	const ids: number[] = [pad];
	for (const ch of phonemes) {
		const id = vocab.get(ch);
		if (id !== undefined && ch !== "$") ids.push(id);
	}
	ids.push(pad);
	return ids;
}

/**
 * Phoneme text in pieces the model reads whole: sentences packed together up
 * to KOKORO_MAX_TOKENS; a longer sentence splits at commas, then spaces
 * (kokoro-engine.js chunks).
 */
export function kokoroPieces(phonemes: string, countTokens: (piece: string) => number): string[] {
	const units: string[] = [];
	const SPLIT = [/(?<=[,;:—])\s+/, /\s+/];
	const explode = (piece: string, level: number) => {
		if (countTokens(piece) <= KOKORO_MAX_TOKENS) {
			units.push(piece);
			return;
		}
		const re = SPLIT[level];
		if (!re) {
			for (let i = 0; i < piece.length; i += KOKORO_MAX_TOKENS) units.push(piece.slice(i, i + KOKORO_MAX_TOKENS));
			return;
		}
		const parts = piece.split(re).filter(Boolean);
		if (parts.length < 2) explode(piece, level + 1);
		else for (const part of parts) explode(part, level + 1);
	};
	for (const sentence of phonemes.match(/[^.!?…]+[.!?…]+["”»)]*|[^.!?…]+$/g) || [phonemes]) {
		if (sentence.trim()) explode(sentence.trim(), 0);
	}
	const out: string[] = [];
	let cur = "";
	for (const u of units) {
		const next = cur ? `${cur} ${u}` : u;
		if (cur && countTokens(next) > KOKORO_MAX_TOKENS) {
			out.push(cur);
			cur = u;
		} else cur = next;
	}
	if (cur) out.push(cur);
	return out;
}

/** The voice's style row for a piece of `tokens` ids (pads included). */
export function kokoroStyle(voice: Float32Array, tokens: number): Float32Array {
	const n = Math.min(Math.max(tokens - 2, 0), 509);
	return voice.slice(n * KOKORO_STYLE_DIM, (n + 1) * KOKORO_STYLE_DIM);
}

/** 16-bit mono PCM WAV of float samples, as tts-synth.py writes. */
export function wavPcm16(samples: Float32Array, rate = KOKORO_SAMPLE_RATE): Uint8Array {
	const out = new Uint8Array(44 + samples.length * 2);
	const view = new DataView(out.buffer);
	const text = (at: number, s: string) => {
		for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
	};
	text(0, "RIFF");
	view.setUint32(4, 36 + samples.length * 2, true);
	text(8, "WAVE");
	text(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	text(36, "data");
	view.setUint32(40, samples.length * 2, true);
	for (let i = 0; i < samples.length; i++) {
		const v = Math.max(-1, Math.min(1, samples[i]));
		view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
	}
	return out;
}
