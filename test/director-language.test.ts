/**
 * The AI Director in the app's language: the prompt line naming it, the
 * spoken-reply voice (and so the G2P rules) per language, and canned hub
 * bubbles that reach the model in English while the chat shows them translated.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createTranslator } from "use-intl";
import { buildDirectorSystem } from "../lib/ai-director/agent-loop";
import { directorHistory, hubEnglish } from "../lib/ai-director/hub-history";
import {
	DEFAULT_REPLY_VOICE,
	directorLanguageLine,
	directorUiLocale,
	REPLY_VOICE_BY_LANG,
	replyVoiceFor,
	withDirectorLanguage,
} from "../lib/ai-director/reply-language";
import { LOCALES } from "../lib/i18n/locales";
import { voiceLanguage } from "../lib/speech-g2p/index";

const G2P_FOR_LOCALE: Record<string, string> = {
	en: "en-us",
	es: "es",
	fr: "fr",
	it: "it",
	pt: "pt-br",
	hi: "hi",
	ja: "ja",
	zh: "zh",
};

test("every app language has a Kokoro voice the engine knows, read by that language's G2P", () => {
	const engine = readFileSync(path.join(process.cwd(), "public/cfs-web/kokoro-engine.js"), "utf8");
	const list = /KOKORO_VOICE_IDS = \[([\s\S]*?)\];/.exec(engine)?.[1] ?? "";
	const known = new Set([...list.matchAll(/"([a-z]{2}_[a-z]+)"/g)].map((m) => m[1]));
	assert.ok(known.size > 40, "the engine's voice list was read");
	for (const locale of LOCALES) {
		const voice = REPLY_VOICE_BY_LANG[locale];
		assert.ok(voice, `a voice for ${locale}`);
		assert.ok(known.has(voice), `${voice} is a Kokoro voice`);
		assert.equal(voiceLanguage(voice), G2P_FOR_LOCALE[locale], `${voice} goes through the ${locale} G2P`);
	}
});

test("with no voice chosen, a reply speaks in the app's language", () => {
	assert.equal(replyVoiceFor({ locale: "es", text: "Listo." }), "ef_dora");
	assert.equal(replyVoiceFor({ locale: "fr", text: "C’est prêt." }), "ff_siwis");
	assert.equal(replyVoiceFor({ locale: "pt", text: "Pronto." }), "pf_dora");
	assert.equal(replyVoiceFor({ locale: "it", text: "Fatto." }), "if_sara");
	assert.equal(replyVoiceFor({ locale: "hi", text: "हो गया।" }), "hf_alpha");
	assert.equal(replyVoiceFor({ locale: "ja", text: "完了しました。" }), "jf_alpha");
	assert.equal(replyVoiceFor({ locale: "zh", text: "完成了。" }), "zf_xiaobei");
	assert.equal(replyVoiceFor({ locale: "en", text: "Done." }), DEFAULT_REPLY_VOICE);
	assert.equal(replyVoiceFor({ locale: null, text: "Done." }), DEFAULT_REPLY_VOICE);
	// The settings default is af_heart: it counts as no choice.
	assert.equal(replyVoiceFor({ voiceId: "af_heart", locale: "es", text: "Listo." }), "ef_dora");
	assert.equal(replyVoiceFor({ voiceId: "", locale: "zh", text: "好的" }), "zf_xiaobei");
});

test("the reply's own script wins when it is clear", () => {
	// An English fallback reply in a Japanese app is not read with Japanese rules.
	assert.equal(replyVoiceFor({ locale: "ja", text: "Something went wrong." }), "af_heart");
	assert.equal(replyVoiceFor({ locale: "hi", text: "Something went wrong." }), "af_heart");
	// Kanji alone looks Chinese; in a Japanese app it is Japanese.
	assert.equal(replyVoiceFor({ locale: "ja", text: "動画" }), "jf_alpha");
	// A Spanish answer in an English app.
	assert.equal(replyVoiceFor({ locale: "en", text: "Hola, el video está listo para la revisión." }), "ef_dora");
});

test("an explicit voice is kept whatever the language", () => {
	assert.equal(replyVoiceFor({ voiceId: "am_adam", locale: "es", text: "Listo." }), "am_adam");
	assert.equal(replyVoiceFor({ voiceId: "jm_kumo", locale: "en", text: "Done." }), "jm_kumo");
	assert.equal(replyVoiceFor({ voiceId: "clone:1234", locale: "fr", text: "Prêt." }), "clone:1234");
});

test("the prompt names the user's language in one line; English adds nothing", () => {
	assert.equal(directorLanguageLine("en"), "");
	assert.equal(directorLanguageLine("xx"), "");
	assert.match(directorLanguageLine("es"), /^The user reads the app in Spanish: write what you say to them in Spanish\./);
	assert.match(directorLanguageLine("pt"), /Brazilian Portuguese/);
	assert.match(directorLanguageLine("zh"), /Simplified Chinese/);
	assert.equal(withDirectorLanguage("SYSTEM", "en"), "SYSTEM");
	assert.equal(withDirectorLanguage("SYSTEM", "ja"), `SYSTEM\n${directorLanguageLine("ja")}`);
	// Node has no document: English, so server-side prompts are unchanged.
	assert.equal(directorUiLocale(), "en");
	const plain = buildDirectorSystem(false, "CATALOG");
	assert.doesNotMatch(plain, /reads the app in/);
	const french = buildDirectorSystem(false, "CATALOG", "fr");
	assert.match(french, /reads the app in French/);
	assert.ok(french.endsWith("TOOLS:\nCATALOG"), "the tool catalog stays last");
});

test("the language line follows <html lang> in the browser", () => {
	const g = globalThis as { document?: unknown };
	const before = g.document;
	try {
		g.document = { documentElement: { lang: "it" } };
		assert.equal(directorUiLocale(), "it");
		assert.match(withDirectorLanguage("S"), /Italian/);
		g.document = { documentElement: { lang: "pt-BR" } };
		assert.equal(directorUiLocale(), "pt");
		g.document = { documentElement: { lang: "de" } };
		assert.equal(directorUiLocale(), "en");
	} finally {
		g.document = before;
	}
});

test("canned hub bubbles go to the model in English and show translated", () => {
	const es = JSON.parse(
		readFileSync(path.join(process.cwd(), "lib/i18n/messages/es/tourHub.json"), "utf8"),
	);
	const tEs = createTranslator({ locale: "es", messages: { tourHub: es }, namespace: "tourHub.hub" }) as unknown as (
		key: string,
		values?: Record<string, string>,
	) => string;
	const shown = tEs("whichPipeline");
	assert.notEqual(shown, "Which pipeline should we work in?");
	assert.equal(hubEnglish("whichPipeline"), "Which pipeline should we work in?");
	assert.equal(
		hubEnglish("workingIn", { detail: "Ads. Three templates" }),
		"Working in Ads. Three templates",
	);
	const history = directorHistory([
		{ role: "assistant", text: tEs("greeting"), modelText: hubEnglish("greeting") },
		{ role: "user", text: "Haz un video" },
		{ role: "assistant", text: shown, modelText: hubEnglish("whichPipeline") },
		{ role: "user", text: tEs("newPipeline"), modelText: hubEnglish("newPipeline") },
		{ role: "assistant", text: "Respuesta del modelo" },
		{ role: "assistant", text: tEs("doingThat"), modelText: hubEnglish("doingThat"), pending: true },
	]);
	assert.deepEqual(history, [
		{ role: "user", text: "Haz un video" },
		{ role: "assistant", text: "Which pipeline should we work in?" },
		{ role: "user", text: "Create a new pipeline" },
		{ role: "assistant", text: "Respuesta del modelo" },
	]);
});
