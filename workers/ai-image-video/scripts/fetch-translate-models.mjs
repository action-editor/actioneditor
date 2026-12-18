/**
 * Fetch every translation model a pair of the eight Kokoro languages uses
 * (src/translate-plan.mjs translateModels) into EC_TRANSLATE_MODELS, then
 * translate once from disk alone, so an image whose translation cannot run
 * offline fails its build. Run by scripts/install-translate.sh.
 */

import { prefetchTranslateModels, translateText } from "../src/translate-local.mjs";
import { translateModels } from "../src/translate-plan.mjs";

const models = await prefetchTranslateModels(translateModels(), { ...process.env, EC_TRANSLATE_OFFLINE: "0" });
console.log(`[fetch-translate-models] ${models.length} models: ${models.join(", ")}`);

const offline = { ...process.env, EC_TRANSLATE_OFFLINE: "1" };
// An opus-mt pair, an M2M100 pair and a pair through English.
for (const [source, target, text] of [
	["en", "es", "Good morning. We make a short video today."],
	["en", "pt", "Good morning. We make a short video today."],
	["es", "fr", "Buenos días. Hoy hacemos un video corto."],
]) {
	const out = await translateText({ text, source, target }, offline);
	if (!out.trim() || out.trim() === text) throw new Error(`${source} → ${target} did not translate offline`);
	console.log(`[fetch-translate-models] ${source} → ${target}: ${out}`);
}
