/**
 * The interview's voices on the desktop (job host, stage 7): Kokoro-82M with
 * the editor's eSpeak-free phonemes (lib/desktop/kokoro.ts, lib/speech-g2p),
 * the model and voices the app ships (scripts/desktop/fetch-core-models.mjs),
 * on onnxruntime-web's WebAssembly build (ort-node-shim.ts). A box speaks
 * through tts-synth.py, whose kokoro_onnx phonemizes with eSpeak NG (GPL).
 *
 * The mouth timings beside each WAV (`<wav>.visemes.json`, which the interview
 * reads for its cue windows) come from the box's own tts-visemes.py, run with
 * the face tools' Python: its energy path, since that Python has neither the
 * boxes' Whisper aligner nor Kokoro's phoneme durations.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
	KOKORO_MODEL_URL,
	KOKORO_TOKENIZER_URL,
	kokoroIds,
	kokoroPieces,
	kokoroStyle,
	kokoroVocab,
	kokoroVoiceUrl,
	wavPcm16,
} from "../../lib/desktop/kokoro";
import { createPhonemizer, voiceLanguage } from "../../lib/speech-g2p/index";
import { modelFileFor } from "./assets";
import { InferenceSession, Tensor } from "./ort-node-shim";
import { serverDir } from "./server";

/** The speech dictionaries the editor's worker reads (public/generated/speech-g2p). */
function g2pDataDir(): string {
	const served = path.join(serverDir(), "public", "generated", "speech-g2p");
	return fs.existsSync(served) ? served : path.resolve(__dirname, "..", "..", "public", "generated", "speech-g2p");
}

type Loaded = {
	session: Awaited<ReturnType<typeof InferenceSession.create>>;
	vocab: Map<string, number>;
	phonemizer: ReturnType<typeof createPhonemizer>;
};
let loaded: Promise<Loaded> | null = null;

function load(): Promise<Loaded> {
	loaded ??= (async () => {
		const model = modelFileFor(KOKORO_MODEL_URL);
		const tokenizer = modelFileFor(KOKORO_TOKENIZER_URL);
		if (!model || !tokenizer) throw new Error("This copy of the app has no Kokoro voice model.");
		const dir = g2pDataDir();
		const phonemizer = createPhonemizer({
			text: async (p) => fs.promises.readFile(path.join(dir, ...p.split("/")), "utf8"),
			gzipBytes: async (p) => {
				const raw = await fs.promises.readFile(path.join(dir, ...p.split("/")));
				const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
				return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
			},
		});
		const vocab = kokoroVocab(JSON.parse(fs.readFileSync(tokenizer, "utf8")));
		return { session: await InferenceSession.create(model), vocab, phonemizer };
	})();
	loaded.catch(() => {
		loaded = null;
	});
	return loaded;
}

/** 24 kHz mono speech for `text` in a Kokoro voice, as the editor speaks it. */
export async function kokoroSpeech(text: string, voice: string): Promise<Uint8Array> {
	const t = String(text ?? "").trim();
	if (!t) throw new Error("No words to speak.");
	const lang = voiceLanguage(voice);
	if (!lang) throw new Error(`No pronunciation rules for the Kokoro voice "${voice}".`);
	const voiceFile = modelFileFor(kokoroVoiceUrl(voice));
	if (!voiceFile) throw new Error(`This copy of the app has no Kokoro voice "${voice}".`);
	const { session, vocab, phonemizer } = await load();
	const raw = fs.readFileSync(voiceFile);
	const style = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
	const phonemes = await phonemizer.phonemize(t, lang);
	const parts: Float32Array[] = [];
	for (const piece of kokoroPieces(phonemes, (s) => kokoroIds(vocab, s).length)) {
		const ids = kokoroIds(vocab, piece);
		const out = await session.run({
			input_ids: new Tensor("int64", BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
			style: new Tensor("float32", kokoroStyle(style, ids.length), [1, 256]),
			speed: new Tensor("float32", [1], [1]),
		});
		parts.push(out.waveform.data as Float32Array);
	}
	const joined = new Float32Array(parts.reduce((sum, p) => sum + p.length, 0));
	let at = 0;
	for (const p of parts) {
		joined.set(p, at);
		at += p.length;
	}
	return wavPcm16(joined);
}

/** `<wav>.visemes.json` from tts-visemes.py, as tts-synth.py writes it; a failure leaves none (the cue window falls back). */
function writeVisemes(python: string, scripts: string, text: string, wav: string): Promise<void> {
	const code = [
		"import importlib.util, sys",
		"spec = importlib.util.spec_from_file_location('v', sys.argv[1])",
		"m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
		"events, source = m.events_for_speech(sys.argv[2], sys.argv[3], 0.0, None)",
		"m.write_viseme_json(sys.argv[3] + '.visemes.json', events, source, sys.argv[2])",
	].join("\n");
	return new Promise((resolve) => {
		const child = spawn(python, ["-c", code, path.join(scripts, "tts-visemes.py"), text, wav], { stdio: "ignore", windowsHide: true });
		const timer = setTimeout(() => child.kill(), 60_000);
		child.on("error", () => resolve());
		child.on("close", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

/** The interview's `synthSpeech` (interview-job.mjs): Kokoro voices only; a clone voice stays on the boxes. */
export function hostSynthSpeech(python: string, scripts: string) {
	return async ({ text, voiceId, refAudioPath, outPath }: { text: string; voiceId?: string; refAudioPath?: string; outPath: string }) => {
		if (refAudioPath) throw new Error("A cloned voice (Chatterbox) is not on this computer.");
		fs.writeFileSync(outPath, await kokoroSpeech(text, voiceId || "af_heart"));
		await writeVisemes(python, scripts, text, outPath);
		return outPath;
	};
}
