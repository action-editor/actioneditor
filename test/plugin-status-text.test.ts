/**
 * The sentences the app and the broker say about a plugin or a tool server
 * (lib/desktop/plugin-status-text.ts), and the native dialogs' words
 * (lib/desktop/plugin-prompt.ts, `pluginDialogText`): every one is in every
 * language, and the modules that say them say them in the table's words.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ToolServerBook } from "../lib/desktop/node/tool-servers";
import { toolServerFailureText } from "../lib/desktop/node/tool-server-client";
import { pluginDialogText } from "../lib/desktop/plugin-prompt";
import JSZip from "jszip";
import { inspectPluginPackage } from "../lib/desktop/node/plugin-package";
import { FILES_CHANGED, installRefusal, MANIFEST_CHANGED, type PluginRow } from "../lib/desktop/plugin-registry";
import { PLUGIN_STATUS_TEXT, type PluginStatusTextKey, pluginStatusFill, pluginStatusMatch, pluginStatusSentence, pluginStatusTextKey } from "../lib/desktop/plugin-status-text";
import { LOCALES } from "../lib/i18n/locales";
import { pluginStatusPageText } from "../lib/i18n/plugin-status-page-text";
import { ToolServerError } from "../lib/tool-servers/net";

type Messages = Record<string, unknown> & { statusText: Record<string, string>; dialogs: Record<string, string>; keys: Record<string, string>; blocked: Record<string, string>; opened: Record<string, string> };

function messages(locale: string): Messages {
	return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "i18n", "messages", locale, "plugins.json"), "utf8")) as Messages;
}

const KEYS = Object.keys(PLUGIN_STATUS_TEXT) as PluginStatusTextKey[];

test("the English file says each sentence exactly as the code does", () => {
	const en = messages("en");
	assert.deepEqual(Object.keys(en.statusText).sort(), [...KEYS].sort());
	for (const key of KEYS) assert.equal(en.statusText[key], PLUGIN_STATUS_TEXT[key], key);
});

test("every language has every sentence, dialog line and block line, in its own words", () => {
	const en = messages("en");
	for (const locale of LOCALES) {
		const own = messages(locale);
		for (const group of ["statusText", "dialogs", "blocked", "opened"] as const) {
			assert.deepEqual(Object.keys(own[group]).sort(), Object.keys(en[group]).sort(), `${locale}.${group}`);
			for (const [key, value] of Object.entries(own[group])) {
				assert.ok(typeof value === "string" && value.trim(), `${locale}.${group}.${key}`);
				// The same {values} as English: a dropped one would show a hole, an extra one a raw brace.
				assert.deepEqual(value.match(/\{\w+\}/g)?.sort() ?? [], en[group][key].match(/\{\w+\}/g)?.sort() ?? [], `${locale}.${group}.${key}`);
				if (locale !== "en" && !["ok"].includes(key)) assert.notEqual(value, en[group][key], `${locale}.${group}.${key} is still English`);
			}
		}
		// A tool server's key hint has its own words, and the unused label is gone.
		assert.ok(own.keys.whenOnServer && own.keys.whenOnServer !== own.keys.whenOn, `${locale}.keys.whenOnServer`);
		assert.equal("enterLabel" in own.keys, false, `${locale}.keys.enterLabel`);
	}
	assert.match(messages("en").keys.whenOnServer, /tool server/);
	assert.doesNotMatch(messages("en").keys.whenOnServer, /plugin/i);
});

test("a sentence is known by its words, and anything else is left as it came", () => {
	for (const key of KEYS) assert.equal(pluginStatusTextKey(PLUGIN_STATUS_TEXT[key]), key);
	assert.equal(pluginStatusTextKey(`  ${PLUGIN_STATUS_TEXT.offline}  `), "offline");
	assert.equal(pluginStatusTextKey("The upload failed (500)"), null);
	assert.equal(pluginStatusTextKey(null), null);
	const fr = messages("fr").statusText;
	const say = (sentence: string) => pluginStatusSentence(sentence, (key) => fr[key]);
	assert.equal(say(PLUGIN_STATUS_TEXT.hungTwice), fr.hungTwice);
	assert.equal(say("A plugin's own error"), "A plugin's own error");
	// A translator that fails (a language file from before the key) shows the English.
	assert.equal(
		pluginStatusSentence(PLUGIN_STATUS_TEXT.offline, () => {
			throw new Error("missing");
		}),
		PLUGIN_STATUS_TEXT.offline,
	);
});

test("the modules that say these sentences say them in the table's words", async () => {
	assert.equal(FILES_CHANGED, PLUGIN_STATUS_TEXT.filesChanged);
	assert.equal(MANIFEST_CHANGED, PLUGIN_STATUS_TEXT.manifestChanged);
	assert.equal(toolServerFailureText(new Error("boom"), false), PLUGIN_STATUS_TEXT.serverNotMcp);
	assert.equal(toolServerFailureText(new ToolServerError("unauthorized", "x"), true), PLUGIN_STATUS_TEXT.serverKeyRefused);
	assert.equal(toolServerFailureText(new ToolServerError("unauthorized", "x"), false), PLUGIN_STATUS_TEXT.serverWantsSignIn);

	// The book's own states, asked through its one door.
	const party = { name: "S", enabled: true, grants: [] as string[], servers: [{ url: "http://127.0.0.1:9/mcp", secret: "key" }] };
	const book = new ToolServerBook({ party: () => party, hasSecret: () => false, fetch: async () => ({ ok: false, code: "failed", error: "x" }) as never, changed: () => undefined, log: () => undefined, limits: { retryMs: [] } });
	assert.equal(book.state("x")?.error, PLUGIN_STATUS_TEXT.serverNotAllowed);
	party.grants = ["director.tools"];
	assert.equal(book.state("x")?.error, PLUGIN_STATUS_TEXT.serverNeedsKey);
	const cold = new ToolServerBook({ party: () => ({ ...party, servers: [{ url: "http://127.0.0.1:9/mcp" }] }), hasSecret: () => true, fetch: async () => ({ ok: false, code: "failed", error: "x" }) as never, changed: () => undefined, log: () => undefined, limits: { retryMs: [] } });
	assert.deepEqual(await cold.call("x", "t", {}), { ok: false, error: PLUGIN_STATUS_TEXT.serverNotConnected });

	// The sentences made deeper down are read from the source: they are thrown from inside a request.
	const root = path.join(import.meta.dirname, "..");
	const client = fs.readFileSync(path.join(root, "lib", "desktop", "node", "tool-server-client.ts"), "utf8");
	assert.ok(client.includes(`"${PLUGIN_STATUS_TEXT.serverUnreachable}"`));
	assert.ok(client.includes(`"${PLUGIN_STATUS_TEXT.serverTooSlow}"`));
	assert.ok(fs.readFileSync(path.join(root, "lib", "desktop", "plugin-fetch.ts"), "utf8").includes(`"${PLUGIN_STATUS_TEXT.offline}"`));
	// The broker takes its sentences from the table itself, and the app's file dialogs take their titles from the language files.
	const broker = fs.readFileSync(path.join(root, "packages", "actioneditor-editor", "services", "plugins", "broker.ts"), "utf8");
	for (const key of ["pageDidNotStart", "hungRestarted", "hungTwice", "notRunning"]) assert.ok(broker.includes(`PLUGIN_STATUS_TEXT.${key}`), key);
	// Its toast is put into the page's language, not shown in English.
	assert.match(broker, /toast\.error\(name, pluginStatusPageText\(words\(err\)\)\)/);
	assert.doesNotMatch(broker, /toast\.error\(name, words\(err\)\)/);
	const main = fs.readFileSync(path.join(root, "desktop", "src", "plugins.ts"), "utf8");
	for (const key of ["addTitle", "addFilter", "folderTitle"]) assert.ok(main.includes(`pluginDialogText(locale, "${key}")`), key);
	assert.doesNotMatch(main, /title: "/, "no dialog title is written in English in the main process");
});

test("the native dialogs' words come in the app's language, with English behind them", () => {
	assert.equal(pluginDialogText("en", "addTitle"), "Add Plugin");
	assert.equal(pluginDialogText("es", "addTitle"), "Añadir plugin");
	assert.equal(pluginDialogText("ja", "folderTitle"), "プラグインのフォルダーを読み込む");
	assert.equal(pluginDialogText("fr", "openedTitle", { name: "Bonjour" }), "« Bonjour » a été ajouté et est désactivé");
	for (const locale of LOCALES) assert.ok(pluginDialogText(locale, "addFilter").includes("Action Editor"), locale);
});

/** use-intl's way with `{name}`, enough for these sentences. */
function fill(template: string, values: Record<string, string>): string {
	return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

test("a refusal with values in it is found again by its words, and its values go into the translation", () => {
	const said = pluginStatusFill("newerInstalled", { current: "2.0.0", incoming: "1.0.0" });
	assert.equal(said, "A newer version of this plugin (2.0.0) is already installed. Remove it first to go back to 1.0.0.");
	assert.deepEqual(pluginStatusMatch(said), { key: "newerInstalled", values: { current: "2.0.0", incoming: "1.0.0" } });
	const pt = messages("pt").statusText;
	const say = (sentence: string) => pluginStatusSentence(sentence, (key, values) => fill(pt[key], values));
	assert.equal(say(said), "Uma versão mais nova deste plugin (2.0.0) já está instalada. Remova-a primeiro para voltar à 1.0.0.");
	assert.ok(say(pluginStatusFill("idClash", { other: "com.example.other" })).includes("“com.example.other”"));
	// Each sentence with values comes back as itself: a value never swallows the words after it.
	for (const key of KEYS) {
		const names = PLUGIN_STATUS_TEXT[key].match(/\{(\w+)\}/g)?.map((n) => n.slice(1, -1)) ?? [];
		const values = Object.fromEntries(names.map((name, i) => [name, `v${i} (x)`]));
		assert.deepEqual(pluginStatusMatch(pluginStatusFill(key, values)), { key, values }, key);
	}
	// A plugin.json mistake meant for the author stays as it came.
	assert.equal(pluginStatusMatch('The plugin\'s page "index.html" is not in the plugin.'), null);
});

test("the refusals for adding a plugin are said in the table's words", async () => {
	const row = (over: Partial<PluginRow>): PluginRow =>
		({ id: "com.example.hello", version: "1.2.0", source: "package", dir: "/p", hash: "h", enabled: false, grants: [], lastError: null, installedAt: "2026-12-03T00:00:00.000Z", ...over }) as PluginRow;
	const incoming = { id: "com.example.hello", version: "1.2.0", source: "package" as const };
	const refusals = [
		installRefusal([row({})], incoming),
		installRefusal([row({})], { ...incoming, version: "1.0.0" }),
		installRefusal([row({ source: "folder" })], incoming),
		installRefusal([row({ source: "tool-server" })], incoming),
		installRefusal([row({ source: "tool-server" })], { ...incoming, source: "tool-server" }),
		installRefusal([row({ source: "folder", dir: "/a" })], { ...incoming, source: "folder", dir: "/b" }),
		installRefusal([row({ source: "package" })], { ...incoming, source: "folder" }),
		installRefusal([row({ id: "com.other.hello" })], incoming, () => "hello"),
	];
	assert.deepEqual(
		refusals.map((sentence) => pluginStatusTextKey(sentence)),
		["versionInstalled", "newerInstalled", "loadedFromFolder", "addedAsServer", "serverAlreadyAdded", "loadedFromOtherFolder", "installedFromFile", "idClash"],
	);

	const junk = await inspectPluginPackage(new Uint8Array([1, 2, 3, 4]));
	assert.equal(junk.ok ? null : junk.error, PLUGIN_STATUS_TEXT.fileDamaged);
	const zip = new JSZip();
	zip.file("index.html", "<p>hi</p>");
	const bytes = await zip.generateAsync({ type: "uint8array" });
	const bare = await inspectPluginPackage(bytes);
	assert.equal(bare.ok ? null : bare.error, PLUGIN_STATUS_TEXT.fileNotPlugin);
	const big = await inspectPluginPackage(bytes, { limits: { maxPackedBytes: 10 } });
	assert.equal(big.ok ? null : pluginStatusTextKey(big.error), "fileTooLarge");

	// The app's own refusals are filled from the table, never written out in English.
	const main = fs.readFileSync(path.join(import.meta.dirname, "..", "desktop", "src", "plugins.ts"), "utf8");
	for (const key of ["fileDamaged", "fileTooLarge", "fileUnreadable", "filesChangedWhileDeciding"]) assert.ok(main.includes(`pluginStatusFill("${key}"`), key);
	assert.doesNotMatch(main, /"This file is damaged/);
});

test("a toast outside React says the app's sentences in the page's language", () => {
	const notRunning = PLUGIN_STATUS_TEXT.notRunning;
	assert.equal(pluginStatusPageText(notRunning, "en"), notRunning);
	assert.equal(pluginStatusPageText(notRunning, "fr"), "Le plugin n’est pas en cours d’exécution.");
	assert.equal(pluginStatusPageText(notRunning, "ja"), "プラグインは実行されていません。");
	for (const locale of LOCALES) {
		const said = pluginStatusPageText(notRunning, locale);
		assert.ok(said.length > 0, locale);
		if (locale !== "en") assert.notEqual(said, notRunning, locale);
	}
	// A sentence with a value keeps it.
	const installed = pluginStatusFill("versionInstalled", { version: "2.1.0" });
	assert.match(pluginStatusPageText(installed, "es"), /2\.1\.0/);
	assert.notEqual(pluginStatusPageText(installed, "es"), installed);
	// A plugin's own words are shown as they came; outside a page the language is English.
	assert.equal(pluginStatusPageText("Webhook answered 500", "fr"), "Webhook answered 500");
	assert.equal(pluginStatusPageText(notRunning), notRunning);
});
