/**
 * Translation on this machine, the way the app's browser tab translates
 * (packages/openreel-ui/services/browser-translate): the same opus-mt and
 * M2M100 models through transformers.js, the same route for each pair, one
 * sentence at a time, q8 weights. Here it runs on the CPU through
 * onnxruntime-node instead of the browser's wasm. Used by a fleet box's
 * /control/translate, the vision server and the GPU panel (translate-box.mjs,
 * workers/gpu-panel/gpu-panel.mjs).
 *
 * transformers.js lives in its own folder, EC_TRANSFORMERS_DIR (default
 * /opt/translate-js, scripts/install-translate.sh), at the app's version, so
 * its onnxruntime-node does not move the worker's. Without that folder the
 * package is looked up beside this file (a development checkout).
 *
 * The models live in EC_TRANSLATE_MODELS (default /opt/translate-models when
 * it exists, an image's; else ~/ec-models/translate),
 * laid out as transformers.js caches them (<dir>/Xenova/<model>/...). With
 * EC_TRANSLATE_OFFLINE=1 (an image whose models are baked) nothing is
 * downloaded; otherwise a missing model comes from the Hugging Face hub once.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { joinTranslated, planTranslation, splitForTranslation, translateModels, translationRoute } from "./translate-plan.mjs";

/** The version the app's tab runs (package.json @huggingface/transformers). */
export const TRANSFORMERS_VERSION = "4.2.0";

export const TRANSFORMERS_DIR_DEFAULT = "/opt/translate-js";

/**
 * @param {Record<string, string | undefined>} [env]
 */
export function transformersDir(env = process.env) {
	return env.EC_TRANSFORMERS_DIR || TRANSFORMERS_DIR_DEFAULT;
}

export const TRANSLATE_MODELS_DIR_IMAGE = "/opt/translate-models";

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {(path: string) => boolean} [exists]
 */
export function translateModelsDir(env = process.env, exists = existsSync) {
	if (env.EC_TRANSLATE_MODELS) return env.EC_TRANSLATE_MODELS;
	if (exists(TRANSLATE_MODELS_DIR_IMAGE)) return TRANSLATE_MODELS_DIR_IMAGE;
	return join(env.HOME || homedir(), "ec-models", "translate");
}

/**
 * The transformers.js entry in EC_TRANSFORMERS_DIR, or null when that folder does not have it.
 * @param {Record<string, string | undefined>} [env]
 * @param {(path: string) => boolean} [exists]
 */
export function transformersEntry(env = process.env, exists = existsSync) {
	const dir = transformersDir(env);
	if (!exists(join(dir, "node_modules", "@huggingface", "transformers", "package.json"))) return null;
	try {
		return createRequire(join(dir, "package.json")).resolve("@huggingface/transformers");
	} catch {
		return null;
	}
}

/**
 * Whether this machine can translate with these models now: transformers.js
 * is installed and, offline, every model is on disk.
 * @param {Record<string, string | undefined>} [env]
 * @param {(path: string) => boolean} [exists]
 */
export function localTranslateReady(env = process.env, exists = existsSync) {
	if (!transformersEntry(env, exists)) return false;
	if (env.EC_TRANSLATE_OFFLINE !== "1") return true;
	const dir = translateModelsDir(env, exists);
	return translateModels().every((model) => exists(join(dir, model, "config.json")));
}

/**
 * Whether transformers.js is there to be used. npm writes its own list at the end of an install: before
 * that the package's folder exists, and an import that finds half of it fails in this process for good.
 * @param {Record<string, string | undefined>} [env]
 * @param {(path: string) => boolean} [exists]
 */
export function translateProgramInstalled(env = process.env, exists = existsSync) {
	const modules = join(transformersDir(env), "node_modules");
	return exists(join(modules, ".package-lock.json")) && exists(join(modules, "@huggingface", "transformers", "package.json"));
}

/** What a translation reads of a model. */
const MODEL_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/encoder_model_quantized.onnx", "onnx/decoder_model_merged_quantized.onnx"];

/**
 * The environment for translating `source` to `target` on a machine that may still be fetching its models:
 * a model that is not all on disk yet is fetched now, whatever EC_TRANSLATE_OFFLINE says. Two that fetch
 * the same file do not disturb each other: transformers.js renames a file into place once it is whole.
 * @param {{ source: string, target: string }} pair
 * @param {Record<string, string | undefined>} [env]
 * @param {(path: string) => boolean} [exists]
 */
export function translateEnvNow({ source, target }, env = process.env, exists = existsSync) {
	const dir = translateModelsDir(env, exists);
	const models = (translationRoute(source, target) ?? []).map((leg) => planTranslation(leg.source, leg.target).model);
	const here = models.every((model) => MODEL_FILES.every((file) => exists(join(dir, model, file))));
	return here ? env : { ...env, EC_TRANSLATE_OFFLINE: "0" };
}

let mod = null;
let loaded = null;
let loadedModel = "";
/** One translation at a time: one model in memory, and a second call waits its turn. */
let queue = Promise.resolve();

async function transformers(env) {
	if (!mod) {
		const entry = transformersEntry(env);
		mod = entry ? await import(pathToFileURL(entry).href) : await import("@huggingface/transformers");
	}
	const dir = translateModelsDir(env);
	const offline = env.EC_TRANSLATE_OFFLINE === "1";
	mod.env.cacheDir = dir;
	mod.env.useFSCache = true;
	// Offline the cache folder is read as local models (the same layout); online the hub fills it.
	mod.env.allowLocalModels = offline;
	mod.env.localModelPath = `${dir}/`;
	mod.env.allowRemoteModels = !offline;
	return mod;
}

async function loadModel(model, env) {
	if (loaded && loadedModel === model) return loaded;
	const old = loaded;
	loaded = null;
	loadedModel = "";
	await old?.dispose?.().catch(() => {});
	const { pipeline } = await transformers(env);
	loaded = await pipeline("translation", model, { dtype: "q8", device: "cpu" });
	loadedModel = model;
	return loaded;
}

function textOf(out) {
	const item = Array.isArray(out) ? out[0] : out;
	if (item && typeof item === "object" && "translation_text" in item) return String(item.translation_text ?? "");
	return typeof item === "string" ? item : "";
}

async function oneStep(text, source, target, env, before) {
	const plan = planTranslation(source, target);
	if (!plan) throw new Error(`No ${source} to ${target} translation model.`);
	const chunks = splitForTranslation(text);
	if (!chunks.length) return "";
	const translator = await loadModel(plan.model, env);
	const opts = { max_new_tokens: 512 };
	if (plan.srcLang && plan.tgtLang) {
		opts.src_lang = plan.srcLang;
		opts.tgt_lang = plan.tgtLang;
	}
	const translated = [];
	let asked = 0;
	let answered = 0;
	for (const [i, chunk] of chunks.entries()) {
		before(i / chunks.length);
		let out = "";
		// An emoji, a number or a line of dashes has no word: the models answer nothing to it, or something made up.
		if (/\p{L}/u.test(chunk.text)) {
			asked++;
			out = textOf(await translator(`${plan.prefix ?? ""}${chunk.text}`, opts)).trim();
			if (out) answered++;
		}
		// What has no answer stays as it was, so that nothing is lost without a sign.
		translated.push(out || chunk.text);
	}
	return asked > 0 && answered === 0 ? "" : joinTranslated(chunks, translated);
}

/**
 * The translation of `text` from `source` to `target` (two-letter codes of
 * the eight Kokoro languages). Same language, or nothing to translate,
 * returns the text as it is. `before` hears before each sentence how much of
 * the translation is done, from 0 to 1, and stops it by throwing (a cancelled
 * job's).
 * @param {{ text?: unknown, source?: unknown, target?: unknown }} input
 * @param {Record<string, string | undefined>} [env]
 * @param {(part: number) => unknown} [before]
 */
export function translateText({ text, source, target }, env = process.env, before = undefined) {
	const input = String(text ?? "").trim();
	const from = String(source ?? "").split("-")[0].toLowerCase();
	const to = String(target ?? "").split("-")[0].toLowerCase();
	if (!input || from === to) return Promise.resolve(input);
	const route = translationRoute(from, to);
	if (!route) return Promise.reject(new Error(`No ${from} to ${to} translation model.`));
	const run = async () => {
		let out = input;
		for (const [i, leg] of route.entries()) out = await oneStep(out, leg.source, leg.target, env, (part) => before?.((i + part) / route.length));
		if (!out.trim()) throw new Error("Translation came back empty.");
		return out;
	};
	const next = queue.then(run, run);
	queue = next.catch(() => {});
	return next;
}

/** Load each model once, so its files are on disk (an image build). Returns the model ids. */
export async function prefetchTranslateModels(models = translateModels(), env = process.env) {
	const done = [];
	for (const model of models) {
		await loadModel(model, env);
		done.push(model);
	}
	const old = loaded;
	loaded = null;
	loadedModel = "";
	await old?.dispose?.().catch(() => {});
	return done;
}
