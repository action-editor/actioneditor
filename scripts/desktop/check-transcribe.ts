/**
 * Captions a known recording with the real native programs on this system,
 * through the same code the desktop app runs (lib/desktop/node/whisper-run.ts),
 * and fails unless the words and their times come out right.
 *
 *   pnpm exec tsx scripts/desktop/check-transcribe.ts
 *
 * The recording is whisper.cpp's own eleven-second sample (kept beside the
 * program by build-native.mjs); the model is the one the app ships with
 * (fetch-core-models.mjs).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transcribeFile } from "../../lib/desktop/node/whisper-run";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(ROOT, "desktop/resources/bin", `${process.platform}-${process.arch}`);
const exe = process.platform === "win32" ? ".exe" : "";
const MODEL = path.join(ROOT, "desktop/resources/models/ggerganov/whisper.cpp/resolve/main/ggml-base.bin");

const need = {
	"whisper-cli": path.join(BIN, "whisper", `whisper-cli${exe}`),
	ffmpeg: path.join(BIN, "ffmpeg", `ffmpeg${exe}`),
	sample: path.join(BIN, "whisper", "selftest.wav"),
	model: MODEL,
};
const missing = Object.entries(need).filter(([, file]) => !fs.existsSync(file));
if (missing.length) {
	console.error(`[desktop:check] cannot run the captions check, missing: ${missing.map(([name, file]) => `${name} (${path.relative(ROOT, file)})`).join(", ")}`);
	process.exit(1);
}

async function main() {
	const started = Date.now();
	let lastProgress = 0;
	const out = await transcribeFile({
		input: need.sample,
		model: need.model,
		whisperCli: need["whisper-cli"],
		ffmpeg: need.ffmpeg,
		threads: Math.max(1, Math.min(8, os.cpus().length - 2)),
		// The graphics path differs by runner; the processor path is the one every computer has.
		useGpu: false,
		onProgress: (fraction) => {
			lastProgress = fraction;
		},
	});
	const seconds = ((Date.now() - started) / 1000).toFixed(1);

	const problems: string[] = [];
	const text = out.text.toLowerCase();
	if (!text.includes("ask not what your country can do for you")) problems.push(`the text is not the sample's: "${out.text}"`);
	// The model is multilingual and is not told the language: it has to hear English.
	if (out.language !== "en") problems.push(`heard the language as "${out.language}", not "en"`);
	if (out.words.length < 18 || out.words.length > 30) problems.push(`${out.words.length} words, expected about 22`);
	if (out.durationSec === null || Math.abs(out.durationSec - 11) > 0.5) problems.push(`duration ${out.durationSec}, expected about 11 s`);
	for (let i = 0; i < out.words.length; i++) {
		const word = out.words[i];
		if (!(word.end >= word.start) || word.start < 0 || word.end > 11.5) problems.push(`word ${i} "${word.text}" has times ${word.start}-${word.end}`);
		if (i > 0 && word.start < out.words[i - 1].start) problems.push(`word ${i} "${word.text}" starts before the one in front of it`);
	}
	const last = out.words.at(-1);
	if (last && last.end < 8) problems.push(`the last word ends at ${last.end} s: the times do not span the recording`);

	console.log(`[desktop:check] captions in ${seconds} s (progress reached ${Math.round(lastProgress * 100)}%): ${out.text}`);
	console.log(`[desktop:check] ${out.words.length} words, first ${JSON.stringify(out.words[0])}, last ${JSON.stringify(last)}`);
	if (problems.length) {
		console.error(`[desktop:check] captions are wrong:\n  ${problems.join("\n  ")}`);
		process.exit(1);
	}
	console.log("[desktop:check] captions: the words and their times are right");
}

main().catch((err) => {
	console.error(`[desktop:check] captions failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
