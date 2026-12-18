/**
 * The one table of permission sentences (lib/desktop/plugin-permission-text.ts):
 * no permission a manifest may ask for is without a sentence, in any language,
 * and every sentence can be filled without use-intl, as the app's native
 * prompt does.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTranslator } from "use-intl";
import { LOCALES } from "../lib/i18n/locales";
import { describePermission, PLUGIN_FIXED_PERMISSIONS } from "../lib/desktop/plugin-manifest";
import {
	fillPluginText,
	PLUGIN_PERMISSION_GROUP,
	PLUGIN_PERMISSION_MESSAGES,
	PLUGIN_PERMISSION_UNKNOWN,
	PLUGIN_PERMISSION_VALUES,
	PLUGIN_TARGET_GROUP,
	PLUGIN_TARGET_MESSAGES,
	PLUGIN_TARGET_VALUES,
	PLUGIN_TEXT_AREA,
	type PluginPermissionMessageKey,
	pluginPermissionText,
	pluginTargetText,
} from "../lib/desktop/plugin-permission-text";
import { pluginPermissionSentence, pluginPromptText } from "../lib/desktop/plugin-prompt";

const MESSAGES_DIR = path.join(import.meta.dirname, "..", "lib", "i18n", "messages");

type Area = Record<string, Record<string, string>>;

function area(locale: string): Area {
	return JSON.parse(readFileSync(path.join(MESSAGES_DIR, locale, `${PLUGIN_TEXT_AREA}.json`), "utf8")) as Area;
}

/** One permission of every kind `describePermission` knows. */
const SAMPLES = [
	...PLUGIN_FIXED_PERMISSIONS,
	"network:hooks.example.com",
	"network:local:8188",
	"network:lan:192.168.1.20:8188",
] as const;

const placeholders = (message: string) => [...new Set([...message.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

test("every kind of permission has an entry in the table, and nothing else does", () => {
	const kinds = new Set(SAMPLES.map((permission) => describePermission(permission)?.key));
	assert.ok(!kinds.has(undefined), "every sample is a permission the manifest module knows");
	assert.deepEqual([...kinds].sort(), Object.keys(PLUGIN_PERMISSION_MESSAGES).sort());
	// The fixed list is the manifest module's own: a permission added there must be worded here.
	for (const permission of PLUGIN_FIXED_PERMISSIONS) {
		assert.ok(permission in PLUGIN_PERMISSION_MESSAGES, `${permission} has no sentence`);
	}
	const keys = Object.values(PLUGIN_PERMISSION_MESSAGES);
	assert.equal(new Set(keys).size, keys.length, "no two permissions share a sentence");
	for (const key of keys) assert.match(key, /^[a-zA-Z]+$/, `${key}: a message key cannot hold a dot`);
});

test("a permission maps to its sentence and its values, as strings", () => {
	assert.deepEqual(pluginPermissionText("project.read"), { key: "projectRead", values: {} });
	assert.deepEqual(pluginPermissionText("secrets"), { key: "secrets", values: {} });
	assert.deepEqual(pluginPermissionText("network:hooks.example.com"), { key: "networkHost", values: { host: "hooks.example.com" } });
	assert.deepEqual(pluginPermissionText("network:local:8188"), { key: "networkLocal", values: { port: "8188" } });
	assert.deepEqual(pluginPermissionText("network:lan:192.168.1.20:8188"), {
		key: "networkLan",
		values: { host: "192.168.1.20", port: "8188" },
	});
	assert.deepEqual(pluginPermissionText("files.everything"), { key: PLUGIN_PERMISSION_UNKNOWN, values: { permission: "files.everything" } });
	for (const permission of SAMPLES) {
		const text = pluginPermissionText(permission);
		assert.deepEqual(Object.keys(text.values).sort(), [...(PLUGIN_PERMISSION_VALUES[text.key] ?? [])].sort(), `${permission}: the values the table says`);
	}
});

test("only a network permission names a place", () => {
	for (const permission of PLUGIN_FIXED_PERMISSIONS) assert.equal(pluginTargetText(permission), null);
	assert.equal(pluginTargetText("files.everything"), null);
	assert.deepEqual(pluginTargetText("network:hooks.example.com"), { key: "host", values: { host: "hooks.example.com" } });
	assert.deepEqual(pluginTargetText("network:local:8188"), { key: "local", values: { port: "8188" } });
	assert.deepEqual(pluginTargetText("network:lan:192.168.1.20:8188"), { key: "lan", values: { host: "192.168.1.20", port: "8188" } });
});

test("fillPluginText fills plain places and leaves the rest", () => {
	assert.equal(fillPluginText("port {port} on {host}", { host: "a.example", port: "8188" }), "port 8188 on a.example");
	assert.equal(fillPluginText("{host} and {other}", { host: "a.example" }), "a.example and {other}");
	assert.equal(fillPluginText("{toString}", {}), "{toString}");
});

for (const locale of LOCALES) {
	test(`${locale}: every permission and every place has a sentence, with the values it takes`, () => {
		const messages = area(locale);
		const permissionKeys: PluginPermissionMessageKey[] = [...Object.values(PLUGIN_PERMISSION_MESSAGES), PLUGIN_PERMISSION_UNKNOWN];
		assert.deepEqual(Object.keys(messages[PLUGIN_PERMISSION_GROUP]).sort(), [...permissionKeys].sort(), `${locale}: permissions`);
		for (const key of permissionKeys) {
			const message = messages[PLUGIN_PERMISSION_GROUP][key];
			assert.ok(typeof message === "string" && message.trim(), `${locale} permissions.${key} is empty`);
			assert.deepEqual(placeholders(message), [...(PLUGIN_PERMISSION_VALUES[key] ?? [])].sort(), `${locale} permissions.${key}: placeholders`);
			// The native prompt has no ICU: nothing but plain {name} places, no quoting.
			assert.ok(!/[{][^}]*,|'/.test(message), `${locale} permissions.${key} must be plain text with {name} places`);
		}
		const targetKeys = Object.values(PLUGIN_TARGET_MESSAGES);
		assert.deepEqual(Object.keys(messages[PLUGIN_TARGET_GROUP]).sort(), [...targetKeys].sort(), `${locale}: targets`);
		for (const key of targetKeys) {
			const message = messages[PLUGIN_TARGET_GROUP][key];
			assert.deepEqual(placeholders(message), [...PLUGIN_TARGET_VALUES[key]].sort(), `${locale} targets.${key}: placeholders`);
			assert.ok(!/[{][^}]*,|'/.test(message), `${locale} targets.${key} must be plain text with {name} places`);
		}
	});

	test(`${locale}: next-intl and the plain filler write the same sentence`, () => {
		const messages = area(locale);
		const errors: string[] = [];
		const t = createTranslator({ locale, messages: { [PLUGIN_TEXT_AREA]: messages }, onError: (error) => errors.push(error.message) }) as unknown as (
			key: string,
			values?: Record<string, string>,
		) => string;
		for (const permission of [...SAMPLES, "files.everything"]) {
			const text = pluginPermissionText(permission);
			const viaIntl = t(`${PLUGIN_TEXT_AREA}.${PLUGIN_PERMISSION_GROUP}.${text.key}`, text.values);
			const plain = fillPluginText(messages[PLUGIN_PERMISSION_GROUP][text.key], text.values);
			assert.equal(viaIntl, plain, `${locale} ${permission}`);
			assert.ok(!plain.includes("{"), `${locale} ${permission}: a place was left unfilled`);
			for (const value of Object.values(text.values)) assert.ok(plain.includes(value), `${locale} ${permission}: ${value} is in the sentence`);
			const target = pluginTargetText(permission);
			if (target) {
				assert.equal(
					t(`${PLUGIN_TEXT_AREA}.${PLUGIN_TARGET_GROUP}.${target.key}`, target.values),
					fillPluginText(messages[PLUGIN_TARGET_GROUP][target.key], target.values),
					`${locale} ${permission}: the place`,
				);
			}
		}
		assert.deepEqual(errors, []);
	});
}

test("a translation is not the English sentence left in place", () => {
	const english = area("en")[PLUGIN_PERMISSION_GROUP];
	for (const locale of LOCALES) {
		if (locale === "en") continue;
		const own = area(locale)[PLUGIN_PERMISSION_GROUP];
		for (const key of Object.keys(english)) assert.notEqual(own[key], english[key], `${locale} permissions.${key} is still English`);
	}
});

// ---------------------------------------------------------------- the app's own prompt (lib/desktop/plugin-prompt.ts)

const PROMPT_VALUES: Record<string, string[]> = { title: ["name"], byline: ["author", "version"], newPermission: ["permission"], serverTitle: ["name"], serverByline: ["url"], downloadedFrom: ["url"], siteApproved: ["site"] };

for (const locale of LOCALES) {
	test(`${locale}: the prompt's lines are plain text with the places the app fills`, () => {
		const prompt = (area(locale) as unknown as { prompt: Record<string, string> }).prompt;
		const english = (area("en") as unknown as { prompt: Record<string, string> }).prompt;
		assert.deepEqual(Object.keys(prompt).sort(), Object.keys(english).sort());
		for (const [key, message] of Object.entries(prompt)) {
			assert.deepEqual(placeholders(message), [...(PROMPT_VALUES[key] ?? [])].sort(), `${locale} prompt.${key}: placeholders`);
			assert.ok(!/[{][^}]*,/.test(message), `${locale} prompt.${key} must be plain text with {name} places`);
			if (locale !== "en") assert.notEqual(message, english[key], `${locale} prompt.${key} is still English`);
		}
	});

	test(`${locale}: the prompt words each permission as the Plugins tab does`, () => {
		const messages = area(locale);
		const asks = SAMPLES.map((permission, i) => ({ permission, approvedBefore: i === 0 }));
		const text = pluginPromptText(locale, { name: "Clip list", author: "Example Co", version: "1.2.0", folder: true, filesChanged: true, asks });
		assert.ok(text.message.includes("Clip list"));
		assert.ok(text.detail.includes("Example Co") && text.detail.includes("1.2.0"));
		assert.ok(!/[{}]/.test(text.message + text.detail), "no place left unfilled");
		assert.equal(text.buttons.length, 2);
		assert.notEqual(text.buttons[0], text.buttons[1]);
		const prompt = (messages as unknown as { prompt: Record<string, string> }).prompt;
		assert.deepEqual(text.buttons, [prompt.dontAllow, prompt.allow]);
		for (const line of [prompt.folder, prompt.changed, prompt.willBeAbleTo, prompt.footer]) assert.ok(text.detail.includes(line));
		for (const ask of asks) {
			const described = pluginPermissionText(ask.permission);
			const sentence = fillPluginText(messages[PLUGIN_PERMISSION_GROUP][described.key], described.values);
			assert.equal(pluginPermissionSentence(locale, ask.permission), sentence);
			// One was approved before, so every other is marked as new.
			const line = ask.approvedBefore ? sentence : fillPluginText(prompt.newPermission, { permission: sentence });
			assert.ok(text.detail.split("\n").includes(`  •  ${line}`), `${locale} ${ask.permission}`);
		}
	});
}

test("the prompt: nothing is marked new on a first approval, and a plugin that asks for nothing says so", () => {
	const first = pluginPromptText("en", { name: "Hello", author: "A", version: "1.0.0", folder: false, filesChanged: false, asks: [{ permission: "project.read", approvedBefore: false }] });
	assert.equal(first.message, "Switch on the plugin “Hello”?");
	assert.deepEqual(first.detail.split("\n"), [
		"By A. Version 1.0.0.",
		"",
		"It will be able to:",
		"  •  Read the project that is open in the editor",
		"",
		"It runs only while the editor on this computer is open. Switch it on only if you trust who made it.",
	]);
	const none = pluginPromptText("fr", { name: "Hello", author: "A", version: "1.0.0", folder: false, filesChanged: false, asks: [] });
	assert.ok(none.detail.includes(area("fr").permissionsNone as unknown as string));
	assert.ok(!none.detail.includes("Il pourra"));
});
