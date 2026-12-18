/**
 * The GPU studio page's words (workers/gpu-panel/page-text.json): every text its script shows and every job the
 * panel server lists is there in every language, with the same <n> tags and {parts} as the English; and the server
 * sends one language, safely. The page's static text is checked in a browser (test/browser/gpu-panel-text.spec.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { panelKeys } from "../scripts/gpu-panel-text-keys";
import { PAGE_TEXT_SLOT, pageLangFor, withPageText } from "../workers/gpu-panel/panel-host.mjs";

const words = JSON.parse(readFileSync("workers/gpu-panel/page-text.json", "utf8")) as { languages: Record<string, string>; text: Record<string, Record<string, string>> };
const LANGS = Object.keys(words.languages).filter((l) => l !== "en");
const marks = (s: string) => [...s.matchAll(/<\/?\d+>|\{[a-zA-Z]\w*\}/g)].map((m) => m[0]).sort();

test("the editor's eight languages, each with every text", () => {
	assert.deepEqual(Object.keys(words.languages), ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"]);
	const keys = Object.keys(words.text.es);
	for (const lang of LANGS) assert.deepEqual(Object.keys(words.text[lang]).sort(), [...keys].sort(), lang);
});

test("every text the script shows and every job is translated", () => {
	const missing = [...panelKeys()].filter((k) => !(k in words.text.es));
	assert.deepEqual(missing, [], "run: pnpm exec tsx scripts/gpu-panel-text-keys.ts, then translate what it lists");
});

test("translations keep their tags and parts", () => {
	for (const lang of LANGS) {
		for (const [en, tr] of Object.entries(words.text[lang])) {
			assert.ok(tr.trim(), `${lang}: empty for ${en}`);
			assert.deepEqual(marks(tr), marks(en), `${lang}: ${en} → ${tr}`);
		}
	}
});

test("the server sends one language, picked by cookie then browser, and no text can close the script", () => {
	const json = JSON.stringify({ ...words, text: { ...words.text, es: { ...words.text.es, Start: "</script><b>x" } } });
	const page = withPageText(`<script>const ALL = ${PAGE_TEXT_SLOT};</script>`, json, "es");
	assert.ok(!page.includes("</script><b>"));
	const sent = JSON.parse(page.slice(page.indexOf("= ") + 2, page.lastIndexOf(";</script>")).replace(/<\\\//g, "</"));
	assert.equal(sent.lang, "es");
	assert.deepEqual(Object.keys(sent.text), ["es"]);
	assert.equal(withPageText(`x ${PAGE_TEXT_SLOT}`, json, "xx").includes('"lang":"en"'), true);
	assert.equal(pageLangFor("fr-CA,fr;q=0.9,en;q=0.5", "", words.languages), "fr");
	assert.equal(pageLangFor("de-DE,ja;q=0.8", "", words.languages), "ja");
	assert.equal(pageLangFor("fr-FR", "a=1; ae_lang=zh", words.languages), "zh");
	assert.equal(pageLangFor("", "ae_lang=xx", words.languages), "en");
});

test("the page's buttons are the brand green, with a focus ring and live status lines", () => {
	const html = readFileSync("workers/gpu-panel/gpu-panel.html", "utf8");
	assert.match(html, /button \{ background: var\(--brand\); color: var\(--on-brand\);/);
	assert.match(html, /:focus-visible \{ outline: 2px solid var\(--brand\)/);
	assert.match(html, /<p id="start-error" role="alert"/);
	assert.match(html, /<p id="start-note" role="status"/);
	assert.match(html, /class="skip" href="#app-main"/);
});
