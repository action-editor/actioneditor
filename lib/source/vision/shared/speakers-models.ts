/**
 * The two voice models, the same files a vision box bakes
 * (workers/vision/Dockerfile): pyannote segmentation 3.0 (MIT, CNRS) and NeMo
 * TitaNet small (CC-BY-4.0, NVIDIA), as sherpa-onnx exports. A tab reads them
 * from Hugging Face at a pinned commit, where they are served to browsers; the
 * GitHub release a box downloads from is not.
 *
 * test/speakers-core.test.ts holds the embedding's checksum to the
 * Dockerfile's. The Dockerfile pins the segmentation model by its archive, so
 * that file's checksum here was compared by hand with the model.onnx inside
 * the archive (2026-11-14, identical).
 */

export interface SpeakerModelFile {
	url: string;
	bytes: number;
	sha256: string;
}

export const SPEAKER_SEGMENTATION_FILE: SpeakerModelFile = {
	url: "https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/9403a6902bb58e3d5ae8c7e77c3422de279db2e0/model.onnx",
	bytes: 5_992_913,
	sha256: "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
};

export const SPEAKER_EMBEDDING_FILE: SpeakerModelFile = {
	url: "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf/nemo_en_titanet_small.onnx",
	bytes: 40_257_283,
	sha256: "ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e",
};

/** As workers/ai-image-video/src/speakers-diarize.mjs passes them. */
export const SPEAKER_MIN_DURATION_ON = 0.3;
export const SPEAKER_MIN_DURATION_OFF = 0.5;
