import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detectScriptLang, kokoroVoiceLang, translationPair } from "../lib/speech/script-lang";
import { readSource } from "./helpers/read-source";

test("a Spanish line for an English Kokoro voice needs a translation", () => {
	assert.equal(detectScriptLang("Hola, esta es una prueba para el video"), "es");
	assert.equal(kokoroVoiceLang("af_heart"), "en");
	assert.deepEqual(
		translationPair("Hola, esta es una prueba para el video", "af_heart"),
		{ source: "es", target: "en" },
	);
});

test("the same language, and a voice clone, stay on the original script", () => {
	assert.equal(translationPair("Hello, this is a test for the video", "af_heart"), null);
	assert.equal(translationPair("Hola, esta es una prueba", "ef_dora"), null);
	assert.equal(translationPair("Hola, esta es una prueba", "clone:abc"), null);
	assert.equal(kokoroVoiceLang("11111111-2222-3333-4444-555555555555"), "");
});

test("speech tools accept an edited translation", () => {
	const editor = readSource("lib/mcp/tools/editor.ts");
	const voice = editor.slice(editor.indexOf('name: "editor_add_voiceover"'));
	const presenter = editor.slice(
		editor.indexOf('name: "editor_add_presenter"'),
		editor.indexOf('name: "editor_add_voiceover"'),
	);
	assert.match(voice, /translation:/);
	assert.match(presenter, /translation:/);
	const models = readFileSync("lib/mcp/tools/ai-models.ts", "utf8");
	assert.match(models, /name: "translate"/);
});
