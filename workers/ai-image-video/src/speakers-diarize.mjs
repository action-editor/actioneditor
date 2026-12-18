/**
 * Child process for speakers.mjs: separates the voices in some sound, or
 * (config.mode "prints") makes one voiceprint for each list of stretches in
 * config.spans, with the separator's own voice model.
 *
 *   node speakers-diarize.mjs <samples.f32> <config.json>
 *
 * Reads 16 kHz mono float32 samples, prints { segments }, { prints } or
 * { error } as JSON on stdout. A process of its own, not a thread: sherpa-onnx ships its
 * own ONNX Runtime library, which must not meet onnxruntime-node's in one
 * process, and its process() is synchronous for minutes on a long file.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const SAMPLE_RATE = 16000;

function main() {
	const [samplesPath, configPath] = process.argv.slice(2);
	const bytes = readFileSync(samplesPath);
	const samples = new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 4));
	const { mode, spans, segmentation, embedding, numThreads, numClusters, threshold } = JSON.parse(readFileSync(configPath, "utf8"));
	const sherpa = require("sherpa-onnx-node");
	if (mode === "prints") return { prints: voicePrints(sherpa, samples, spans, embedding, numThreads) };
	const sd = new sherpa.OfflineSpeakerDiarization({
		segmentation: { pyannote: { model: segmentation }, numThreads },
		embedding: { model: embedding, numThreads },
		clustering: numClusters > 0 ? { numClusters } : { numClusters: -1, threshold },
		minDurationOn: 0.3,
		minDurationOff: 0.5,
	});
	return { segments: sd.process(samples).map((s) => ({ start: s.start, end: s.end, speaker: s.speaker })) };
}

/** The stretches of each list laid end to end and read as one voice; null where the model wants more sound. */
function voicePrints(sherpa, samples, spans, model, numThreads) {
	const extractor = new sherpa.SpeakerEmbeddingExtractor({ model, numThreads, debug: false });
	return (Array.isArray(spans) ? spans : []).map((list) => {
		const cuts = (Array.isArray(list) ? list : []).map((s) => [
			Math.max(0, Math.round(s.start * SAMPLE_RATE)),
			Math.min(samples.length, Math.round(s.end * SAMPLE_RATE)),
		]);
		const sound = new Float32Array(cuts.reduce((n, [a, b]) => n + Math.max(0, b - a), 0));
		let at = 0;
		for (const [a, b] of cuts) {
			if (b <= a) continue;
			sound.set(samples.subarray(a, b), at);
			at += b - a;
		}
		if (!sound.length) return null;
		const stream = extractor.createStream();
		stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: sound });
		stream.inputFinished();
		if (!extractor.isReady(stream)) return null;
		return Array.from(extractor.compute(stream));
	});
}

try {
	process.stdout.write(JSON.stringify(main()));
} catch (e) {
	process.stdout.write(JSON.stringify({ error: String(e?.message ?? e) }));
	process.exitCode = 1;
}
