/**
 * The in-browser models, besides the language and picture models
 * (download-consent.ts), that download about 50 MB or more the first time:
 * what each one downloads and how to tell it is here already. Sizes are the
 * files the app's build fetches, read from the Hugging Face hub's file list
 * (or the pinned registries the boxes use), not estimates.
 *
 * A person's action asks through download-consent.ts before one of these
 * loads in a tab (`checkDownload`); each family's own load checks again
 * without asking (`guardDownload`), so nothing downloads that nobody agreed
 * to. Smaller models load without a question: the nudity check (22 MB), Tesseract's
 * English data, MediaPipe's tasks and FFmpeg's core. The who-is-talking
 * models ask: 46 MB of models and a 12.6 MB program file, 56 MB together.
 *
 * The generators (today the talking portrait) keep their
 * files in Cache Storage under their urls, and a target for one of them is
 * read when it is asked for: its download is the files not here yet, so an
 * image edit after a picture asks only for the encoder the picture did not
 * need.
 */

import { LANG_NAME } from "../speech/script-lang";
import { CLIP_WEIGHTS_REVISION } from "../source/vision/shared/clip-input";
import { VISION_INDEX_FILES, visionIndexDownloadBytes } from "../source/vision/shared/models";
import { SPEAKER_EMBEDDING_FILE, SPEAKER_SEGMENTATION_FILE } from "../source/vision/shared/speakers-models";
import { MEANING_FILES as TEXT_EMBED_FILES, meaningFileUrl as textEmbedFileUrl } from "../text-embed/shared/multilingual";
import { areUrlsCached, cachedUrls } from "./model-storage";
import type { DownloadTarget } from "./download-consent";

const HUB = "https://huggingface.co";
/** Where transformers.js keeps hub files, under their hub url. */
const TRANSFORMERS_CACHE = "transformers-cache";

function hubUrl(repo: string, revision: string, path: string): string {
	return `${HUB}/${repo}/resolve/${encodeURIComponent(revision)}/${path}`;
}

// ── Whisper ──────────────────────────────────────────────────────────────────
//
// onnx-community/whisper-small_timestamped (multilingual) at main, as public/cfs-web/stt-model.js
// loads it: an fp32 encoder and q4 merged decoder on a hardware WebGPU adapter,
// q8 for both elsewhere. Bytes from the hub's file list.

const WHISPER_REPO = "onnx-community/whisper-small_timestamped";
/** tokenizer.json, tokenizer_config.json, config.json, generation_config.json, preprocessor_config.json. */
const WHISPER_SMALL_FILES_BYTES = 2_480_466 + 282_683 + 2_227 + 3_893 + 339;
const WHISPER_BUILDS = {
	webgpu: [
		{ path: "onnx/encoder_model.onnx", bytes: 352_791_798 },
		{ path: "onnx/decoder_model_merged_q4.onnx", bytes: 233_421_212 },
	],
	wasm: [
		{ path: "onnx/encoder_model_quantized.onnx", bytes: 92_240_498 },
		{ path: "onnx/decoder_model_merged_quantized.onnx", bytes: 156_795_750 },
	],
} as const;

/** The build a Whisper variant names ("…@webgpu:…" or "…@wasm:q8"). */
function whisperBuild(variant: string | null): keyof typeof WHISPER_BUILDS {
	return variant?.includes("@webgpu") ? "webgpu" : "wasm";
}

export const WHISPER_PURPOSE = "It turns speech into text in this browser, for captions and transcripts.";

/**
 * Whisper's name in the question and in its DownloadConsentError. The caption
 * errors (lib/speech/model-errors.ts) read it to tell a no to Whisper from a
 * no to another model a caption run loads (a translation).
 */
export const WHISPER_DOWNLOAD_LABEL = "Whisper speech model";

/** Whisper for the variant the speech family loads (families/speech.ts). */
export function whisperDownloadTarget(variant: string | null): DownloadTarget {
	const build = whisperBuild(variant);
	const files = WHISPER_BUILDS[build];
	return {
		key: `whisper:${WHISPER_REPO}@${build}`,
		label: WHISPER_DOWNLOAD_LABEL,
		downloadBytes: files.reduce((n, f) => n + f.bytes, WHISPER_SMALL_FILES_BYTES),
		memoryBytes: null,
		present: () => areUrlsCached(TRANSFORMERS_CACHE, files.map((f) => hubUrl(WHISPER_REPO, "main", f.path))),
	};
}

// ── Kokoro ───────────────────────────────────────────────────────────────────
//
// onnx-community/Kokoro-82M-v1.0-ONNX at main, q8 on wasm (public/cfs-web/):
// the model, its tokenizer and config, and one voice (522,240 bytes each).

const KOKORO_REPO = "onnx-community/Kokoro-82M-v1.0-ONNX";
const KOKORO_MODEL = { path: "onnx/model_quantized.onnx", bytes: 92_361_116 };
const KOKORO_SMALL_FILES_BYTES = 3_497 + 113 + 44 + 522_240;

export const KOKORO_PURPOSE = "It reads your script aloud in this browser.";

export function kokoroDownloadTarget(): DownloadTarget {
	return {
		key: `kokoro:${KOKORO_REPO}@wasm:q8`,
		label: "Kokoro voice model",
		downloadBytes: KOKORO_MODEL.bytes + KOKORO_SMALL_FILES_BYTES,
		memoryBytes: null,
		present: () => areUrlsCached(TRANSFORMERS_CACHE, [hubUrl(KOKORO_REPO, "main", KOKORO_MODEL.path)]),
	};
}

/** Every hub file Kokoro loads with its default voice: what the first-use offer downloads. */
export function kokoroHubUrls(voice = "af_heart"): string[] {
	return ["config.json", "tokenizer.json", "tokenizer_config.json", KOKORO_MODEL.path, `voices/${voice}.bin`].map((p) =>
		hubUrl(KOKORO_REPO, "main", p),
	);
}

// ── Chatterbox ───────────────────────────────────────────────────────────────
//
// onnx-community/chatterbox-ONNX at main, as public/cfs-web/chatterbox-tts.worker.js
// loads it: fp32 token embeddings, speech encoder and decoder, and the language
// model in q4f16 on a WebGPU adapter with shader-f16, q4 everywhere else. Each
// part is an .onnx file and its .onnx_data (the repo's use_external_data_format).

const CHATTERBOX_REPO = "onnx-community/chatterbox-ONNX";
const CHATTERBOX_PARTS = [
	{ path: "onnx/embed_tokens.onnx", bytes: 13_286 },
	{ path: "onnx/embed_tokens.onnx_data", bytes: 61_640_704 },
	{ path: "onnx/speech_encoder.onnx", bytes: 1_184_608 },
	{ path: "onnx/speech_encoder.onnx_data", bytes: 591_274_880 },
	{ path: "onnx/conditional_decoder.onnx", bytes: 6_350_448 },
	{ path: "onnx/conditional_decoder.onnx_data", bytes: 533_970_816 },
] as const;
const CHATTERBOX_LANGUAGE_MODEL = {
	q4: [
		{ path: "onnx/language_model_q4.onnx", bytes: 227_911 },
		{ path: "onnx/language_model_q4.onnx_data", bytes: 353_621_248 },
	],
	q4f16: [
		{ path: "onnx/language_model_q4f16.onnx", bytes: 229_388 },
		{ path: "onnx/language_model_q4f16.onnx_data", bytes: 304_737_408 },
	],
} as const;
/** config.json, generation_config.json, preprocessor_config.json, tokenizer.json, tokenizer_config.json. */
const CHATTERBOX_SMALL_FILES_BYTES = 1_097 + 93 + 130 + 28_543 + 244;

export type ChatterboxBuild = keyof typeof CHATTERBOX_LANGUAGE_MODEL;

export const CHATTERBOX_PURPOSE = "It speaks in your cloned voice, in this browser.";

/** Chatterbox with the language model `build` (lib/tts/chatterbox-client.ts picks it as the worker does). */
export function chatterboxDownloadTarget(build: ChatterboxBuild): DownloadTarget {
	const files = [...CHATTERBOX_PARTS, ...CHATTERBOX_LANGUAGE_MODEL[build]];
	return {
		key: `chatterbox:${CHATTERBOX_REPO}@${build}`,
		label: "Voice clone model",
		downloadBytes: files.reduce((n, f) => n + f.bytes, CHATTERBOX_SMALL_FILES_BYTES),
		memoryBytes: null,
		present: () => areUrlsCached(TRANSFORMERS_CACHE, files.map((f) => hubUrl(CHATTERBOX_REPO, "main", f.path))),
	};
}

/** Every hub file Chatterbox loads with the language model `build`: what the first-use offer downloads. */
export function chatterboxHubUrls(build: ChatterboxBuild): string[] {
	const small = ["config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json"];
	return [...small, ...[...CHATTERBOX_PARTS, ...CHATTERBOX_LANGUAGE_MODEL[build]].map((f) => f.path)].map((p) =>
		hubUrl(CHATTERBOX_REPO, "main", p),
	);
}

// ── Translation ──────────────────────────────────────────────────────────────
//
// Xenova's opus-mt pairs and M2M100 418M at main, q8 on wasm
// (browser-translate/translate.worker.ts): encoder_model_quantized.onnx,
// decoder_model_merged_quantized.onnx, tokenizer.json, tokenizer_config.json,
// config.json and generation_config.json, summed from the hub's file list.

const TRANSLATE_DOWNLOAD_BYTES: Record<string, number> = {
	"opus-mt-en-es": 119_377_271,
	"opus-mt-es-en": 119_377_236,
	"opus-mt-en-fr": 113_111_733,
	"opus-mt-fr-en": 113_111_733,
	"opus-mt-en-it": 136_474_044,
	"opus-mt-it-en": 136_865_393,
	"opus-mt-en-zh": 119_495_576,
	"opus-mt-zh-en": 119_495_849,
	"opus-mt-en-hi": 116_657_642,
	"opus-mt-hi-en": 115_710_176,
	"opus-mt-ja-en": 114_701_000,
	"opus-mt-es-fr": 130_793_838,
	"opus-mt-fr-es": 130_793_838,
	"opus-mt-es-it": 112_689_331,
	"opus-mt-it-es": 112_689_331,
	"opus-mt-it-fr": 113_057_156,
	"opus-mt-en-ROMANCE": 119_232_541,
	"opus-mt-ROMANCE-en": 119_234_852,
	m2m100_418M: 639_976_029,
};

function langName(code: string): string {
	return LANG_NAME[code] ?? (code === "ROMANCE" ? "Portuguese" : code);
}

/** "English to Spanish" for an opus-mt variant; null for M2M100, which does many pairs. */
function opusPairWords(variant: string): string | null {
	const m = variant.match(/^opus-mt-([A-Za-z]+)-([A-Za-z]+)$/);
	return m ? `${langName(m[1])} to ${langName(m[2])}` : null;
}

export function translatePurpose(source?: string, target?: string): string {
	return source && target
		? `It translates ${langName(source)} to ${langName(target)} in this browser.`
		: "It translates text in this browser.";
}

/** The translation model `variant` (lib/browser-ai/translate-models.ts). */
export function translateDownloadTarget(variant: string): DownloadTarget {
	const pair = opusPairWords(variant);
	const repo = `Xenova/${variant}`;
	return {
		key: `translate:${variant}`,
		label: pair ? `${pair} translation model` : "M2M100 translation model",
		downloadBytes: TRANSLATE_DOWNLOAD_BYTES[variant] ?? null,
		memoryBytes: null,
		present: () =>
			areUrlsCached(TRANSFORMERS_CACHE, [
				hubUrl(repo, "main", "onnx/encoder_model_quantized.onnx"),
				hubUrl(repo, "main", "onnx/decoder_model_merged_quantized.onnx"),
			]),
	};
}

// ── CLIP ─────────────────────────────────────────────────────────────────────
//
// Xenova/clip-vit-base-patch32 at the pinned revision, both towers q8 on wasm
// (browser-clip/clip.worker.ts), with the tokenizer and configs.

const CLIP_REPO = "Xenova/clip-vit-base-patch32";
const CLIP_TOWERS = [
	{ path: "onnx/text_model_quantized.onnx", bytes: 64_504_507 },
	{ path: "onnx/vision_model_quantized.onnx", bytes: 89_117_001 },
] as const;
/** tokenizer.json, tokenizer_config.json, config.json, preprocessor_config.json. */
const CLIP_SMALL_FILES_BYTES = 2_224_119 + 775 + 4_524 + 520;

export const CLIP_PURPOSE = "It matches the words of a search to what your videos show.";

export function clipDownloadTarget(): DownloadTarget {
	return {
		key: `clip:${CLIP_REPO}@${CLIP_WEIGHTS_REVISION}`,
		label: "CLIP picture search model",
		downloadBytes: CLIP_TOWERS.reduce((n, f) => n + f.bytes, CLIP_SMALL_FILES_BYTES),
		memoryBytes: null,
		present: () => areUrlsCached(TRANSFORMERS_CACHE, CLIP_TOWERS.map((f) => hubUrl(CLIP_REPO, CLIP_WEIGHTS_REVISION, f.path))),
	};
}

// ── The vision index and the meaning vectors ─────────────────────────────────

export const VISION_INDEX_PURPOSE = "It finds faces, objects and words on screen in your videos, so you can search them.";

/** The four index families' files, one worker, one download (lib/source/vision/shared/models.ts). */
export function visionIndexDownloadTarget(): DownloadTarget {
	return {
		key: "vision-index:v1",
		label: "Video search model",
		downloadBytes: visionIndexDownloadBytes(),
		memoryBytes: null,
		present: () => areUrlsCached("openreel-browser-ai-v1-vision-index", VISION_INDEX_FILES.map((f) => f.url)),
	};
}

export const SPEAKERS_PURPOSE = "It tells the voices in a video apart, so you can see who is talking.";

/** public/lib/sherpa-speakers/sherpa-speakers.wasm, the separator's program (test/download-consent holds it to the file). */
export const SPEAKERS_WASM_BYTES = 12_641_133;

/**
 * The two voice models (lib/source/vision/shared/speakers-models.ts) and the
 * program that runs them. Here already when both models are in the cache the
 * worker's client keeps them in (browser-speakers/client.ts, MODEL_CACHE).
 */
export function speakersDownloadTarget(): DownloadTarget {
	const files = [SPEAKER_SEGMENTATION_FILE, SPEAKER_EMBEDDING_FILE];
	return {
		key: "speakers:v1",
		label: "Who is talking model",
		downloadBytes: files.reduce((n, f) => n + f.bytes, SPEAKERS_WASM_BYTES),
		memoryBytes: null,
		present: () => areUrlsCached("speaker-models-v1", files.map((f) => f.url)),
	};
}

export const TEXT_EMBED_PURPOSE = "It finds what you search for by meaning, not only by the exact words.";

/** snowflake-arctic-embed-m-v2.0 (8-bit) at its pinned revision (lib/text-embed/shared/multilingual.ts), from the hub. */
export function textEmbedDownloadTarget(): DownloadTarget {
	const files = Object.values(TEXT_EMBED_FILES);
	return {
		key: `text-embed:${TEXT_EMBED_FILES.model.repo}@${TEXT_EMBED_FILES.model.revision}`,
		label: "Meaning search model",
		downloadBytes: files.reduce((n, f) => n + f.bytes, 0),
		memoryBytes: null,
		present: () => areUrlsCached("openreel-browser-ai-v1-text-embed", files.map((f) => textEmbedFileUrl(f))),
	};
}

// ── The generators ───────────────────────────────────────────────────────────

/** One file a generator keeps in Cache Storage, under its url; null bytes when its size is not published. */
interface CachedFile {
	url: string;
	bytes: number | null;
}

/**
 * A generator's model in Cache Storage `cache`: here when every file is, and
 * a download of the files that are not (all of them the first time), of no
 * stated size when one of those has none.
 */
async function cachedFilesTarget(key: string, label: string, cache: string, files: readonly CachedFile[]): Promise<DownloadTarget> {
	const urls = files.map((f) => f.url);
	const here = await cachedUrls(cache, urls);
	let downloadBytes: number | null = 0;
	for (const f of files) {
		if (here?.has(f.url)) continue;
		downloadBytes = downloadBytes === null || f.bytes === null ? null : downloadBytes + f.bytes;
	}
	return { key, label, downloadBytes, memoryBytes: null, present: () => areUrlsCached(cache, urls) };
}

/** A pack base as the generators' workers join file names to it. */
function packBase(base: string): string {
	return base.replace(/\/$/, "");
}

// ── Talking portrait ─────────────────────────────────────────────────────────
//
// haixin/timeline-studio-onnx-models at a201b681…, its joyvasa/ and
// liveportrait-webgpu/ files flattened under the talking-portrait pack's base
// (the model mirror, or a copy on this origin), as
// browser-talking-portrait/pipeline/model-pack.ts loads them: JoyVASA's audio
// model in 50 MB parts, its motion model and two tables, and LivePortrait's
// appearance, motion, stitching and generator models. The generator is the
// preview's or the quality's, so a quality render after a preview downloads
// only its own. The motion template (9 KB) is read each time, outside the
// cache. Bytes from the hub's file list at that revision. A copy in the older
// single-file layout (OpenReel's manifest names) has no published sizes, so
// its question states none.

const TALKING_PORTRAIT_CACHE = "openreel-browser-ai-v1-talking-portrait";

/** A file the hub split into parts `.part-aa`, `.part-ab`…, each 50,000,000 bytes but the last. */
function parts(name: string, count: number, lastBytes: number): Array<{ file: string; bytes: number }> {
	return Array.from({ length: count }, (_, i) => ({
		file: `${name}.part-a${String.fromCharCode(97 + i)}`,
		bytes: i === count - 1 ? lastBytes : 50_000_000,
	}));
}

const TALKING_PORTRAIT_FILES = [
	...parts("joyvasa-audio.onnx", 8, 28_452_736),
	{ file: "joyvasa-denoiser.onnx", bytes: 33_558_033 },
	{ file: "joyvasa-conditioning.bin", bytes: 14_184 },
	{ file: "joyvasa-schedule.bin", bytes: 408 },
	{ file: "liveportrait-appearance_feature_extractor.onnx", bytes: 3_355_896 },
	...parts("liveportrait-motion-extractor.onnx", 3, 12_593_241),
	{ file: "liveportrait-stitching.onnx", bytes: 182_363 },
];
const TALKING_PORTRAIT_GENERATORS = {
	preview: parts("liveportrait-generator-preview-fp16.onnx", 5, 10_713_705),
	quality: parts("liveportrait-generator-quality-fp16.onnx", 5, 10_713_678),
} as const;

/** The older layout's files, as the loaders fall back to them: one generator for both qualities. */
const TALKING_PORTRAIT_SIMPLIFIED = [
	"joyvasa_hubert.onnx",
	"joyvasa-denoiser.onnx",
	"joyvasa-conditioning.bin",
	"joyvasa-schedule.bin",
	"lp_appearance.onnx",
	"lp_motion.onnx",
	"lp_spade_generator.onnx",
] as const;

export type TalkingPortraitQuality = keyof typeof TALKING_PORTRAIT_GENERATORS;

/** How the pack at a base lays its files out (model-pack.ts resolvePackKind, less "none"). */
export type TalkingPortraitLayout = "timeline-studio" | "simplified";

export const TALKING_PORTRAIT_PURPOSE = "It makes the face in a picture speak your script, in this browser.";

/** The talking-portrait models under the pack base `base` for a `quality` render, as this browser has them now. */
export function talkingPortraitDownloadTarget(
	base: string,
	quality: TalkingPortraitQuality,
	layout: TalkingPortraitLayout = "timeline-studio",
): Promise<DownloadTarget> {
	const root = packBase(base);
	const files: ReadonlyArray<{ file: string; bytes: number | null }> =
		layout === "simplified"
			? TALKING_PORTRAIT_SIMPLIFIED.map((file) => ({ file, bytes: null }))
			: [...TALKING_PORTRAIT_FILES, ...TALKING_PORTRAIT_GENERATORS[quality]];
	return cachedFilesTarget(
		`talking-portrait:${root}@${layout === "simplified" ? layout : quality}`,
		"Talking portrait model",
		TALKING_PORTRAIT_CACHE,
		files.map((f) => ({ url: `${root}/${f.file}`, bytes: f.bytes })),
	);
}
