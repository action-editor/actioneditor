// The Space control page's words (workers/browser-editor-space/node-direct/panel/page-text.ts): every language has
// every key with the same {parts}; every t("…") on the page and every title, blurb, label, option, progress step and
// error the forms show (recipes.ts, panel.ts) is a key; and the page's script parses.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { pageHtml } from "../workers/browser-editor-space/node-direct/panel/page";
import { PAGE_LOCALES, PAGE_TEXT } from "../workers/browser-editor-space/node-direct/panel/page-text";
import { RECIPES } from "../workers/browser-editor-space/node-direct/panel/recipes";

const DIR = "workers/browser-editor-space/node-direct/panel";
const parts = (s: string) => [...s.matchAll(/\{([a-zA-Z]+)\}/g)].map((m) => m[1]).sort();
const keys = Object.keys(PAGE_TEXT.es);

test("every language has every key, with the same {parts}, and nothing empty", () => {
	assert.deepEqual(Object.keys(PAGE_TEXT).sort(), PAGE_LOCALES.filter((l) => l !== "en").sort());
	for (const [lang, table] of Object.entries(PAGE_TEXT)) {
		assert.deepEqual(Object.keys(table).sort(), [...keys].sort(), `${lang}: keys differ from es`);
		for (const [k, v] of Object.entries(table)) {
			assert.ok(v.trim(), `${lang}: "${k}" is empty`);
			assert.deepEqual(parts(v), parts(k), `${lang}: "${k}" has other {parts}`);
		}
	}
});

test("every string the page and the forms show is a key", () => {
	const page = fs.readFileSync(`${DIR}/page.ts`, "utf8");
	const used = new Set<string>();
	for (const m of page.matchAll(/\b(?:t|tn)\("((?:[^"\\]|\\.)+)"/g)) used.add(m[1]);
	for (const m of page.matchAll(/\{ queued: "Waiting", running: "Running", done: "Done", failed: "Failed", cancelled: "Cancelled" \}/g)) for (const w of ["Waiting", "Running", "Done", "Failed", "Cancelled"]) used.add(w);
	const shown = (s: string) => /[a-z]{2}/.test(s) && !["WebM"].includes(s) && !/^\d+p$/.test(s) && !/^[A-Z][a-z]+ \(.+, (female|male)\)$/.test(s);
	for (const r of RECIPES) {
		used.add(r.title);
		used.add(r.blurb);
		for (const f of r.fields) {
			used.add(f.label);
			for (const o of f.options ?? []) if (shown(o.label) && !["English", "Spanish", "French", "Italian", "Portuguese", "Hindi", "Japanese", "Chinese"].includes(o.label)) used.add(o.label);
		}
	}
	const recipes = fs.readFileSync(`${DIR}/recipes.ts`, "utf8");
	for (const m of recipes.matchAll(/ctx\.call\("[a-z_0-9]+", \{[^{}]*\}, "([^"]+)"\)/g)) used.add(m[1]);
	for (const m of recipes.matchAll(/throw new Error\("([^"]+)"\)/g)) used.add(m[1]);
	const panel = fs.readFileSync(`${DIR}/panel.ts`, "utf8");
	for (const m of panel.matchAll(/label: "([A-Z][^"]+)"/g)) used.add(m[1]);
	for (const m of panel.matchAll(/run\.label = "([^"]+)"/g)) used.add(m[1]);
	const missing = [...used].filter((k) => !keys.includes(k));
	assert.deepEqual(missing, [], "strings with no translation");
});

test("the page's script parses, and its texts are inline JSON that cannot close the script", () => {
	const html = pageHtml();
	const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
	assert.equal(scripts.length, 2);
	for (const s of scripts) new vm.Script(s);
	assert.ok(!scripts[0].slice(0, -1).includes("</"), "no </ inside the inline JSON");
	assert.match(html, /--brand:#15803d/);
});

test("the Studio Space's words (workers/zerogpu-studio/i18n.json): every language, every key, every T() in app.py", () => {
	const text = JSON.parse(fs.readFileSync("workers/zerogpu-studio/i18n.json", "utf8")) as Record<string, Record<string, string>>;
	assert.deepEqual(Object.keys(text).sort(), [...PAGE_LOCALES].sort());
	const en = Object.keys(text.en).sort();
	// Gradio has its own keys (image, video, …: groups, not words): ours all start ae_ so none can land on one of them.
	for (const k of en) assert.match(k, /^ae_/, `${k} does not start with ae_`);
	for (const [lang, table] of Object.entries(text)) {
		assert.deepEqual(Object.keys(table).sort(), en, `${lang}: keys differ from en`);
		for (const [k, v] of Object.entries(table)) {
			assert.ok(v.trim(), `${lang}: ${k} is empty`);
			// Gradio formats these as ICU messages: braces would be read as placeholders, and < as a tag.
			assert.ok(!/[{}<]/.test(v), `${lang}: ${k} has { } or <`);
		}
	}
	const app = fs.readFileSync("workers/zerogpu-studio/app.py", "utf8");
	const used = new Set([...app.matchAll(/\bT\("([a-z0-9_]+)"\)/g)].map((m) => m[1]));
	for (const m of app.matchAll(/tchoices\(([^\n]*)\)/g)) for (const k of m[1].matchAll(/\("([a-z0-9_]+)", "/g)) used.add(k[1]);
	for (const m of app.matchAll(/: "([a-z]{2}_[0-9a-z_]+)"/g)) used.add(m[1]);
	const missing = [...used].filter((k) => !(k in text.en));
	assert.deepEqual(missing, [], "keys used in app.py but not in i18n.json");
	assert.ok(used.size > 80, `app.py uses ${used.size} keys`);
});

test("the Studio Space's job messages (workers/zerogpu-studio/messages.json): every language, every say() in app.py, same {parts}", () => {
	const messages = JSON.parse(fs.readFileSync("workers/zerogpu-studio/messages.json", "utf8")) as Record<string, Record<string, string>>;
	assert.deepEqual(Object.keys(messages).sort(), PAGE_LOCALES.filter((l) => l !== "en").sort());
	const keys = Object.keys(messages.es).sort();
	for (const [lang, table] of Object.entries(messages)) {
		assert.deepEqual(Object.keys(table).sort(), keys, `${lang}: keys differ from es`);
		for (const [k, v] of Object.entries(table)) {
			assert.ok(v.trim(), `${lang}: "${k}" is empty`);
			assert.deepEqual(parts(v), parts(k), `${lang}: "${k}" has other {parts}`);
		}
	}
	// Every one-line say("…") in app.py (the longer texts are constants, checked by the count).
	const app = fs.readFileSync("workers/zerogpu-studio/app.py", "utf8");
	const said = [...app.matchAll(/\bsay\("((?:[^"\\]|\\.)*)"[,)]/g)].map((m) => m[1].replace(/\\"/g, '"'));
	const missing = said.filter((s) => !keys.includes(s));
	assert.deepEqual(missing, [], "say() texts in app.py with no translation");
	assert.ok(said.length > 40 && keys.length >= 74, `${said.length} say() calls, ${keys.length} messages`);
});
