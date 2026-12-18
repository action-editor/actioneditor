/**
 * Voice separation in a tab: the sherpa-onnx separator a vision box runs
 * (salad-worker/src/speakers-diarize.mjs), built for the browser by
 * scripts/build-speakers-wasm.sh. A classic worker, loaded by
 * packages/openreel-ui/services/browser-speakers/client.ts.
 *
 * The page sends the two model files once ("load") and then sound to
 * separate, or sound to make voiceprints from ("prints": one for each list
 * of stretches, with the separator's own voice model, as
 * salad-worker/src/speakers-diarize.mjs makes them). process() runs for minutes on a long file and says nothing, so it
 * lives here and the page keeps the job's progress alive.
 *
 * in:  { type: "load", id, segmentation: ArrayBuffer, embedding: ArrayBuffer }
 *      { type: "separate", id, samples: Float32Array, numClusters, threshold, minDurationOn, minDurationOff }
 *      { type: "prints", id, samples: Float32Array, spans: Array<Array<{ start, end }>> }
 * out: { type: "loaded", id } | { type: "segments", id, segments, ms } | { type: "prints", id, prints, ms }
 *      | { type: "error", id, message }
 */

/* global createSherpaSpeakers, createOfflineSpeakerDiarization */
importScripts(`./sherpa-speakers.js${self.location.search}`, "./sherpa-onnx-speaker-diarization.js");

const SEGMENTATION = "/segmentation.onnx";
const EMBEDDING = "/embedding.onnx";
const SAMPLE_RATE = 16000;

let modulePromise = null;
let modelsWritten = false;

function sherpa() {
	modulePromise ??= createSherpaSpeakers({
		// The glue asks for the .wasm under the name it was built with. It gets
		// this worker's own version mark, so a new build is not read from an old cache.
		// With an asset origin on this worker's address (withAssetOrigin in
		// lib/storage/asset-url.ts) the 12 MB .wasm comes from there; the
		// scripts beside this file are always the app's own.
		locateFile: (path) => {
			const query = new URLSearchParams(self.location.search);
			const assets = query.get("assets");
			if (assets && path.endsWith(".wasm")) return `${assets}/lib/sherpa-speakers/sherpa-speakers.wasm?v=${query.get("v") || ""}`;
			return new URL((path.endsWith(".wasm") ? "./sherpa-speakers.wasm" : path) + self.location.search, self.location.href).href;
		},
		print: () => {},
		printErr: () => {},
	});
	return modulePromise;
}

self.onmessage = async (event) => {
	const m = event.data;
	try {
		if (m.type === "load") {
			const Module = await sherpa();
			if (!modelsWritten) {
				Module.FS.writeFile(SEGMENTATION, new Uint8Array(m.segmentation));
				Module.FS.writeFile(EMBEDDING, new Uint8Array(m.embedding));
				modelsWritten = true;
			}
			self.postMessage({ type: "loaded", id: m.id });
			return;
		}
		if (m.type === "separate") {
			if (!modelsWritten) throw new Error("the voice models are not loaded");
			const Module = await sherpa();
			const started = Date.now();
			const numClusters = Number(m.numClusters);
			const separator = createOfflineSpeakerDiarization(Module, {
				segmentation: { pyannote: { model: SEGMENTATION }, numThreads: 1, debug: 0 },
				embedding: { model: EMBEDDING, numThreads: 1, debug: 0 },
				clustering: numClusters > 0 ? { numClusters } : { numClusters: -1, threshold: Number(m.threshold) },
				minDurationOn: Number(m.minDurationOn),
				minDurationOff: Number(m.minDurationOff),
			});
			let segments;
			try {
				segments = separator.process(m.samples).map((s) => ({ start: s.start, end: s.end, speaker: s.speaker }));
			} finally {
				separator.free();
			}
			self.postMessage({ type: "segments", id: m.id, segments, ms: Date.now() - started });
			return;
		}
		if (m.type === "prints") {
			if (!modelsWritten) throw new Error("the voice models are not loaded");
			const Module = await sherpa();
			const started = Date.now();
			const prints = voicePrints(Module, m.samples, Array.isArray(m.spans) ? m.spans : []);
			self.postMessage({ type: "prints", id: m.id, prints, ms: Date.now() - started });
			return;
		}
		throw new Error(`unknown message ${m.type}`);
	} catch (e) {
		self.postMessage({ type: "error", id: m.id, message: String(e && e.message ? e.message : e) });
	}
};

/** A C string on the module's heap; the caller frees it. */
function heapString(Module, text) {
	const n = Module.lengthBytesUTF8(text) + 1;
	const p = Module._malloc(n);
	Module.stringToUTF8(text, p, n);
	return p;
}

/**
 * One voiceprint for each list of stretches, laid end to end and read as one
 * voice; null where the model wants more sound. The C API directly
 * (SherpaOnnxSpeakerEmbeddingExtractor): the upstream wrapper covers only
 * the separator.
 */
function voicePrints(Module, samples, spans) {
	// SherpaOnnxSpeakerEmbeddingExtractorConfig: model, num_threads, debug, provider.
	const model = heapString(Module, EMBEDDING);
	const provider = heapString(Module, "cpu");
	const config = Module._malloc(16);
	Module.setValue(config, model, "i8*");
	Module.setValue(config + 4, 1, "i32");
	Module.setValue(config + 8, 0, "i32");
	Module.setValue(config + 12, provider, "i8*");
	const extractor = Module._SherpaOnnxCreateSpeakerEmbeddingExtractor(config);
	Module._free(config);
	Module._free(model);
	Module._free(provider);
	if (!extractor) throw new Error("the voiceprint model did not load");
	try {
		const dim = Module._SherpaOnnxSpeakerEmbeddingExtractorDim(extractor);
		return spans.map((list) => {
			const cuts = (Array.isArray(list) ? list : []).map((s) => [
				Math.max(0, Math.round(s.start * SAMPLE_RATE)),
				Math.min(samples.length, Math.round(s.end * SAMPLE_RATE)),
			]);
			const total = cuts.reduce((n, [a, b]) => n + Math.max(0, b - a), 0);
			if (!total) return null;
			const heap = Module._malloc(total * 4);
			let at = 0;
			for (const [a, b] of cuts) {
				if (b <= a) continue;
				Module.HEAPF32.set(samples.subarray(a, b), heap / 4 + at);
				at += b - a;
			}
			const stream = Module._SherpaOnnxSpeakerEmbeddingExtractorCreateStream(extractor);
			try {
				Module._SherpaOnnxOnlineStreamAcceptWaveform(stream, SAMPLE_RATE, heap, total);
				Module._SherpaOnnxOnlineStreamInputFinished(stream);
				if (!Module._SherpaOnnxSpeakerEmbeddingExtractorIsReady(extractor, stream)) return null;
				const v = Module._SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(extractor, stream);
				if (!v) return null;
				const print = Array.from(Module.HEAPF32.subarray(v / 4, v / 4 + dim));
				Module._SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(v);
				return print;
			} finally {
				Module._SherpaOnnxDestroyOnlineStream(stream);
				Module._free(heap);
			}
		});
	} finally {
		Module._SherpaOnnxDestroySpeakerEmbeddingExtractor(extractor);
	}
}
