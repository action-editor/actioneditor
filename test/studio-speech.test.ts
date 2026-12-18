/**
 * The studio Space's speech helper (workers/zerogpu-studio/speech/main.ts) and its voice list: the same voices as
 * the editor, phonemes in pieces Kokoro reads whole, and translation plans straight from the editor's table.
 * Data files come from public/generated/speech-g2p (scripts/build-speech-g2p.mjs).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { planTranslation, translationRoute } from "../lib/browser-ai/translate-models";
import { VOICE_PREVIEW_URLS } from "../lib/tts/voice-previews";
import { handle, phonemeChunks } from "../workers/zerogpu-studio/speech/main";

process.env.SPEECH_DATA_DIR = path.resolve("public/generated/speech-g2p");

const app = readFileSync("workers/zerogpu-studio/app.py", "utf8");

test("the studio offers the editor's voices", () => {
	const block = /^VOICES = \[([\s\S]*?)\]/m.exec(app)?.[1] ?? "";
	const studio = [...block.matchAll(/"([a-z][fm]_[a-z]+)"/g)].map((m) => m[1]);
	assert.deepEqual([...studio].sort(), Object.keys(VOICE_PREVIEW_URLS).sort());
	for (const letter of new Set(studio.map((v) => v[0]))) assert.match(app, new RegExp(`"${letter}": "[a-z]{2}"`), `VOICE_LANG has ${letter}`);
});

test("phonemes come in pieces of at most 500 tokens", async () => {
	const long = "Hola, esto es una prueba bastante larga del sistema de voz, con muchas palabras y comas. ".repeat(20);
	const out = (await handle({ op: "phonemes", text: long, voice: "ef_dora" })) as { lang: string; chunks: string[] };
	assert.equal(out.lang, "es");
	assert.ok(out.chunks.length > 1);
	for (const c of out.chunks) assert.ok([...c].length <= 500, `${[...c].length} tokens`);
	const ja = (await handle({ op: "phonemes", text: "こんにちは。", voice: "jf_alpha" })) as { chunks: string[] };
	assert.equal(ja.chunks.length, 1);
	assert.deepEqual(phonemeChunks("a".repeat(1200)).map((c) => c.length), [500, 500, 200]);
});

test("translation plans are the editor's", async () => {
	for (const [source, target] of [["en", "es"], ["ja", "fr"], ["en", "ja"], ["pt", "en"]]) {
		const out = (await handle({ op: "route", source, target, text: "Hi. Bye." })) as { steps: Array<{ variant: string }>; chunks: unknown[] };
		const want = translationRoute(source, target)?.map((s) => planTranslation(s.source, s.target)?.variant);
		assert.deepEqual(out.steps.map((s) => s.variant), want, `${source}→${target}`);
		assert.equal(out.chunks.length, 2);
	}
	const same = (await handle({ op: "route", source: "es", target: "es", text: "Hola." })) as { steps: unknown[] };
	assert.deepEqual(same.steps, []);
	const joined = (await handle({ op: "join", chunks: [{ text: "a", gap: "" }, { text: "b", gap: "" }], translated: ["Hi.", "Bye."] })) as { text: string };
	assert.equal(joined.text, "Hi. Bye.");
});
