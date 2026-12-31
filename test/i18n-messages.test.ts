/**
 * The app's text in other languages (lib/i18n): every language file has the
 * same keys and the same {placeholders} as English, every message parses as
 * ICU, and a request's language comes from the cookie, then Accept-Language.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTranslator } from "use-intl";
import {
	DEFAULT_LOCALE,
	LOCALE_NAMES,
	LOCALES,
	matchAcceptLanguage,
	resolveLocale,
} from "../lib/i18n/locales";

const MESSAGES_DIR = path.join(import.meta.dirname, "..", "lib", "i18n", "messages");

type Tree = { [key: string]: string | Tree };

/** A language's messages: one JSON file per area, keyed by the file's name. */
function areaFiles(locale: string): string[] {
	return readdirSync(path.join(MESSAGES_DIR, locale))
		.filter((f) => f.endsWith(".json"))
		.map((f) => f.slice(0, -".json".length))
		.sort();
}

function load(locale: string): Tree {
	const tree: Tree = {};
	for (const area of areaFiles(locale)) {
		tree[area] = JSON.parse(readFileSync(path.join(MESSAGES_DIR, locale, `${area}.json`), "utf8"));
	}
	return tree;
}

/** Every leaf as "a.b.c" → message. */
function flatten(tree: Tree, prefix = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const [key, value] of Object.entries(tree)) {
		const full = prefix ? `${prefix}.${key}` : key;
		if (typeof value === "string") out.set(full, value);
		else for (const [k, v] of flatten(value, full)) out.set(k, v);
	}
	return out;
}

/** The argument names a message takes: {name}, {count, plural, …}. */
function argumentNames(message: string): string[] {
	return [...new Set([...message.matchAll(/\{\s*([A-Za-z_][\w]*)\s*[,}]/g)].map((m) => m[1]))].sort();
}

const english = flatten(load("en"));

test("every locale has the same area files, each listed in its index.ts, and a name", () => {
	const english = areaFiles("en");
	for (const locale of LOCALES) {
		assert.ok(existsSync(path.join(MESSAGES_DIR, locale, "index.ts")), `messages/${locale}/index.ts is missing`);
		assert.deepEqual(areaFiles(locale), english, `messages/${locale}/ has different area files from messages/en/`);
		const index = readFileSync(path.join(MESSAGES_DIR, locale, "index.ts"), "utf8");
		for (const area of english) {
			assert.match(index, new RegExp(`import ${area} from "\\./${area}\\.json";`), `${locale}/index.ts does not import ${area}.json`);
			assert.match(index, new RegExp(`^\\t${area},$`, "m"), `${locale}/index.ts does not export ${area}`);
		}
		assert.ok(LOCALE_NAMES[locale], `LOCALE_NAMES has no entry for ${locale}`);
	}
});

for (const locale of LOCALES) {
	if (locale === DEFAULT_LOCALE) continue;
	test(`${locale}: same keys and placeholders as English`, () => {
		const own = flatten(load(locale));
		const missing = [...english.keys()].filter((k) => !own.has(k));
		const extra = [...own.keys()].filter((k) => !english.has(k));
		assert.deepEqual(missing, [], `${locale} is missing keys`);
		assert.deepEqual(extra, [], `${locale} has keys English does not`);
		for (const [key, message] of own) {
			assert.deepEqual(argumentNames(message), argumentNames(english.get(key) ?? ""), `${locale} ${key}: placeholders differ`);
		}
	});
}

for (const locale of LOCALES) {
	test(`${locale}: every message formats`, () => {
		const messages = load(locale);
		const errors: string[] = [];
		const t = createTranslator({
			locale,
			messages,
			onError: (error) => errors.push(error.message),
		});
		const plain = t as unknown as (key: string, values?: Record<string, unknown>) => string;
		const rich = t.rich as unknown as (key: string, values?: Record<string, unknown>) => unknown;
		for (const [key, message] of flatten(messages)) {
			const values: Record<string, unknown> = Object.fromEntries(argumentNames(message).map((name) => [name, 2]));
			// Rich-text tags (<b>…</b>, <link>…</link>) need a function each, as t.rich gets them in the app.
			const tags = [...new Set([...message.matchAll(/<([a-zA-Z][\w-]*)>/g)].map((m) => m[1]))];
			for (const tag of tags) values[tag] = (chunks: unknown[]) => chunks.join("");
			const text = tags.length > 0 ? [rich(key, values)].flat().join("") : plain(key, values);
			// Braces quoted on purpose ('{{KEY}}' in a tour) come out as text; any other brace is a placeholder left unformatted.
			const quotedBraces = (message.match(/'[^']*\{[^']*'/g) ?? []).join("").split("{").length - 1;
			assert.ok(text && text.split("{").length - 1 <= quotedBraces, `${locale} ${key} did not format: ${text}`);
			// A straight apostrophe right before a tag quotes it, and the tag is shown as text: type ’ there.
			for (const tag of tags) assert.ok(!text.includes(`<${tag}>`), `${locale} ${key} shows <${tag}> as text: ${text}`);
		}
		assert.deepEqual(errors, []);
	});
}

test("Accept-Language picks the best supported language", () => {
	assert.equal(matchAcceptLanguage(null), "en");
	assert.equal(matchAcceptLanguage(""), "en");
	assert.equal(matchAcceptLanguage("es-MX,es;q=0.9,en;q=0.8"), "es");
	assert.equal(matchAcceptLanguage("fr-FR,fr;q=0.9,es;q=0.5"), "fr");
	assert.equal(matchAcceptLanguage("de-DE,de;q=0.9,es;q=0.5"), "es");
	assert.equal(matchAcceptLanguage("zh-TW,zh;q=0.9"), "zh");
	assert.equal(matchAcceptLanguage("pt-PT"), "pt");
	assert.equal(matchAcceptLanguage("en;q=0.5,es;q=0.9"), "es");
	assert.equal(matchAcceptLanguage("de,fr"), "fr");
	assert.equal(matchAcceptLanguage("de,nl"), "en");
	assert.equal(matchAcceptLanguage("es;q=0,en"), "en");
});

test("the picker's cookie wins over the browser", () => {
	assert.equal(resolveLocale("es", "en-US"), "es");
	assert.equal(resolveLocale("en", "es"), "en");
	assert.equal(resolveLocale("xx", "es"), "es");
	assert.equal(resolveLocale(undefined, undefined), "en");
});

test("every keyboard shortcut has its name and description in the messages, in every language", () => {
	const source = readFileSync(
		path.join(import.meta.dirname, "..", "packages", "actioneditor-editor", "services", "keyboard-shortcuts.ts"),
		"utf8",
	);
	const shortcuts = [...source.matchAll(/id: "([^"]+)",\s*name: "([^"]+)",\s*description: "([^"]+)",\s*category: "([^"]+)"/g)];
	assert.ok(shortcuts.length >= 30, "the shortcut list was read from the service");
	for (const locale of LOCALES) {
		const messages = flatten(load(locale));
		for (const [, id, name, description, category] of shortcuts) {
			assert.ok(messages.get(`shortcuts.items.${id}.name`), `${locale}: ${id} has a name`);
			assert.ok(messages.get(`shortcuts.items.${id}.description`), `${locale}: ${id} has a description`);
			assert.ok(messages.get(`shortcuts.categories.${category}`), `${locale}: category ${category} has a name`);
			// English in the messages is the English in the service, so the fallback and the message never disagree.
			if (locale === DEFAULT_LOCALE) {
				assert.equal(messages.get(`shortcuts.items.${id}.name`), name);
				assert.equal(messages.get(`shortcuts.items.${id}.description`), description);
			}
		}
	}
});
