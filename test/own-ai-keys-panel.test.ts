/**
 * Settings → AI Keys (packages/actioneditor-editor/editor/settings/OwnAiKeysPanel.tsx):
 * a person's own Claude, OpenAI and Gemini keys, and which kinds of work may use each.
 *
 * A key is kept on the account (the server holds it) or on this device (the browser's
 * vault holds it). The panel must reach the server only through lib/llm/own-keys/client
 * and the vault only through lib/llm/own-keys/device, must never draw a stored key (only
 * its last four characters), and must have words for every kind of work in every
 * language. The panel is also rendered to static HTML for an account and for a guest.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as ReactModule from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { LOCALES } from "../lib/i18n/locales";
import { type DeviceKeysState, OWN_KEY_USES, type OwnKeysState } from "../lib/llm/own-keys/uses";

const { createElement } = ReactModule;
// tsx compiles files the root tsconfig excludes (packages/actioneditor-editor) with
// the classic JSX transform, which calls the global React; Next uses react-jsx.
(globalThis as Record<string, unknown>).React = ReactModule;
// "@actioneditor/ui" exports only an "import" condition, which tsx's require cannot
// use: point it at the source, as test/guest-account-panels.test.ts does.
const uiSrc = (sub: string) => fileURLToPath(new URL(`../packages/actioneditor-ui/src/${sub}`, import.meta.url));
const UI_SUBPATH_EXT: Record<string, string> = { components: ".tsx", hooks: ".tsx", lib: ".ts" };
function uiSource(request: string): string {
	if (request === "@actioneditor/ui") return uiSrc("index.ts");
	const sub = /^@actioneditor\/ui\/(components|hooks|lib)\/(.+)$/.exec(request);
	return sub ? uiSrc(`${sub[1]}/${sub[2]}${UI_SUBPATH_EXT[sub[1]]}`) : request;
}
const loader = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = loader._resolveFilename;
loader._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
	return resolveFilename.call(this, uiSource(request), ...rest);
};

const ROOT = path.join(import.meta.dirname, "..");
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
const PANEL = "packages/actioneditor-editor/editor/settings/OwnAiKeysPanel.tsx";
const panel = read(PANEL);
const DIALOGS = "packages/actioneditor-editor/editor/settings/DeviceVaultDialogs.tsx";
const dialogs = read(DIALOGS);

type Tree = { [key: string]: string | Tree };
const messagesFor = (locale: string): Tree => JSON.parse(read(`lib/i18n/messages/${locale}/ownAiKeys.json`));

function leaves(tree: Tree, prefix = ""): Array<[string, string]> {
	return Object.entries(tree).flatMap(([key, value]) =>
		typeof value === "string" ? [[`${prefix}${key}`, value] as [string, string]] : leaves(value, `${prefix}${key}.`),
	);
}

test("the panel reaches the server only through lib/llm/own-keys/client", () => {
	assert.match(panel, /from "@\/lib\/llm\/own-keys\/client"/);
	assert.doesNotMatch(panel, /\bfetch\(/, "the panel calls fetch itself");
	assert.doesNotMatch(panel, /\/api\//, "the panel names a route itself");
	assert.doesNotMatch(panel, /XMLHttpRequest|sendBeacon|EventSource|WebSocket/);
	for (const call of ["loadOwnKeys", "subscribeOwnKeys", "ownKeysStateSync", "saveOwnKey", "removeOwnKey", "saveOwnKeyUses", "listOwnKeyModels"]) {
		assert.ok(panel.includes(`${call}(`) || panel.includes(`${call},`), `the panel does not use ${call}`);
	}
	// The answer-a-question call belongs to the work that uses a key, not to Settings.
	assert.doesNotMatch(panel, /completeViaOwnKey|completeOnDevice|completeWithOwnKeyHere/);
});

test("the panel reaches the vault only through lib/llm/own-keys/device, and never holds the password", () => {
	assert.match(panel, /from "@\/lib\/llm\/own-keys\/device"/);
	assert.doesNotMatch(panel, /services\/secure-storage/, "the panel opens the vault itself");
	for (const call of ["loadDeviceKeys", "subscribeDeviceKeys", "deviceKeysStateSync", "saveDeviceKey", "removeDeviceKey", "saveDeviceKeyUses", "listDeviceKeyModels", "lockDeviceVault"]) {
		assert.ok(panel.includes(`${call}(`) || panel.includes(`${call},`), `the panel does not use ${call}`);
	}
	// A device key is saved by the one call that checks it with the provider first.
	assert.match(panel, /await ensureOpen\(\);\s*await saveDeviceKey\(info\.id, key\)/);
	// The password goes from the dialog to the vault. Neither file keeps or sends it.
	assert.doesNotMatch(panel, /[pP]assword\s*[:=]\s*useState|setPassword\(/);
	assert.doesNotMatch(dialogs, /localStorage|sessionStorage|document\.cookie|console\.|\bfetch\(|\/api\//);
	assert.match(dialogs, /await unlockSession\(password\)/);
	assert.match(dialogs, /await resetDeviceKeys\(\)/);
	// Forgot the password: a confirm first, and it is offered wherever the password is asked for.
	assert.match(dialogs, /onForgot=\{mode === "setup" \? undefined : \(\) => setConfirming\(true\)\}/);
	const unlock = read("packages/actioneditor-editor/components/browser-ai/DeviceKeyUnlock.tsx");
	assert.match(unlock, /<DeviceVaultDialogs mode=\{ask \? "unlock" : null\}/);
	assert.doesNotMatch(unlock, /secure-storage|unlockSession|getSecret/, "the work-raised question opens the vault only through the shared dialogs");
	const boot = read("packages/actioneditor-editor/components/browser-ai/BrowserAiBoot.tsx");
	assert.match(boot, /return host \? null : \(\s*<>\s*<ModelDownloadConsent \/>\s*<DeviceKeyUnlock \/>/, "the question is mounted once per page, never in the AI window");
});

test("a typed key is sent once, cleared, and never kept or drawn", () => {
	// The only place the draft goes is the save call of the row's place.
	assert.match(panel, /await keep\(key\);/);
	assert.equal([...panel.matchAll(/\bkeep\(/g)].length, 1);
	assert.match(panel, /await saveOwnKey\(info\.id, key\)/);
	assert.match(panel, /await saveDeviceKey\(info\.id, key\)/);
	// Cleared whether or not the server kept it.
	assert.match(panel, /finally \{\s*\/\/ The typed key is never shown again, kept or not\.\s*setDraft\(""\);/);
	assert.match(panel, /type="password"/);
	assert.match(panel, /autoComplete="off"/);
	// Nowhere to leave a key behind in this browser.
	assert.doesNotMatch(panel, /localStorage|sessionStorage|indexedDB|document\.cookie|console\./);
	// No reveal: the vault's read and store calls are not the panel's to make.
	assert.doesNotMatch(panel, /getSecret|saveSecret|revealedKeys/);
	// The draft is drawn only as the password input's own value.
	const drawn = [...panel.matchAll(/\{draft\}/g)].length;
	assert.equal(drawn, 1, "the draft is rendered somewhere besides the input's value");
	assert.match(panel, /value=\{draft\}/);
});

test("Settings shows every key, then this panel, on the Keys tab, and AI Models links to it", () => {
	const dialog = read("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx");
	// The Keys list first, then which model does which work.
	assert.match(dialog, /id: "api-keys",[^\n]*\s*render: \(\{ guest \}\) => \(\s*<div[^>]*>[\s\S]*?<KeysPanel guest=\{guest\} \/>[\s\S]*?<OwnAiKeysPanel \/>/);
	// The old generic key panel and its wrapper are gone, not left under the new one.
	assert.doesNotMatch(dialog, /ApiKeysPanel|OlderDeviceKeys/);
	assert.doesNotMatch(panel, /OlderDeviceKeys|resetSecureStorage/);
	const models = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(models, /openSettings\("api-keys"\)/);
	assert.match(models, /useTranslations\("ownAiKeys\.modelsLink"\)/);
});

test("every kind of work, and every other message, has words in every language", () => {
	const english = leaves(messagesFor("en"));
	for (const locale of LOCALES) {
		const tree = messagesFor(locale);
		const own = new Map(leaves(tree));
		for (const use of OWN_KEY_USES) {
			for (const part of ["name", "help"]) {
				assert.ok(own.get(`uses.items.${use}.${part}`)?.trim(), `${locale}: uses.items.${use}.${part} is missing`);
			}
		}
		assert.deepEqual([...own.keys()].sort(), english.map(([key]) => key).sort(), `${locale}: keys differ from English`);
		for (const [key, text] of own) {
			assert.doesNotMatch(text, /BYOK|\bLLM\b|!|！/, `${locale} ${key}: wording rule broken`);
			// Product and provider names stay as they are.
			const en = english.find(([k]) => k === key)?.[1] ?? "";
			for (const name of ["Built In AI", "Claude", "OpenAI", "Gemini", "Product Lab", "SVG"]) {
				assert.equal(text.includes(name), en.includes(name), `${locale} ${key}: ${name} should ${en.includes(name) ? "" : "not "}appear`);
			}
		}
		// Not an English copy: the long sentences differ.
		if (locale !== "en") {
			for (const key of ["intro", "introGuest", "note", "uses.intro", "keys.removeConfirm", "device.intro", "account.intro", "vault.resetBody", "vault.unlockForWork"]) {
				assert.notEqual(own.get(key), new Map(english).get(key), `${locale} ${key} is still English`);
			}
		}
	}
	// Every key the panel asks for exists (t("a.b") and t(`uses.items.${use}.name`)).
	const known = new Set(english.map(([key]) => key));
	const asked = [...panel.matchAll(/\bt\("([\w.]+)"/g)].map((m) => m[1]);
	assert.ok(asked.length > 60, "the panel's message keys were read");
	for (const key of asked) {
		assert.ok(known.has(key), `the panel asks for ownAiKeys.${key}, which has no message`);
	}
	// The vault's dialogs read theirs under "ownAiKeys.vault".
	const vaultAsked = [...dialogs.matchAll(/\bt\("([\w.]+)"/g)].map((m) => m[1]);
	assert.ok(vaultAsked.length >= 9);
	for (const key of vaultAsked) assert.ok(known.has(`vault.${key}`), `the dialogs ask for ownAiKeys.vault.${key}, which has no message`);
	// Nothing is left that says no work uses the keys on this device.
	assert.ok(!known.has("older.help") && ![...known].some((key) => key.startsWith("older.")));
	// Where a device key works is said in plain words.
	for (const key of ["device.limitBrowser", "device.limitTab", "device.limitQueued"]) assert.ok(known.has(key));
});

test("the master password dialog closes only by Cancel, × or Escape, not by a click beside it", () => {
	// A click on the dimmed page (often the one that brings the window forward) closed it, which
	// answered no to the export waiting on the vault: it ran without the Hugging Face sign-in.
	const dialog = read("packages/actioneditor-editor/editor/settings/MasterPasswordDialog.tsx");
	assert.match(dialog, /<DialogContent[^>]*onInteractOutside=\{\(e\) => e\.preventDefault\(\)\}/);
});

test("the master password dialog has its words in every language", () => {
	const dialog = read("packages/actioneditor-editor/editor/settings/MasterPasswordDialog.tsx");
	const english = JSON.parse(read("lib/i18n/messages/en/editorMisc.json")).masterPassword as Tree;
	const keys = leaves(english).map(([key]) => key).sort();
	for (const key of ["lockedOut", "tooManyAttempts", "showPassword", "hidePassword", "forgot"]) assert.ok(keys.includes(key), `masterPassword.${key} is missing`);
	for (const locale of LOCALES) {
		const tree = JSON.parse(read(`lib/i18n/messages/${locale}/editorMisc.json`)).masterPassword as Tree;
		assert.deepEqual(leaves(tree).map(([key]) => key).sort(), keys, `${locale}: masterPassword keys differ from English`);
		const own = new Map(leaves(tree));
		assert.ok(own.get("tooManyAttempts")?.includes("{seconds}"), `${locale}: tooManyAttempts lost its number`);
		if (locale !== "en") {
			for (const key of ["lockedOut", "descriptions.unlock", "descriptions.setup", "titles.unlock"]) {
				assert.notEqual(own.get(key), new Map(leaves(english)).get(key), `${locale} masterPassword.${key} is still English`);
			}
		}
	}
	// The vault's own English never reaches the screen: a refusal is translated here.
	assert.match(dialog, /err instanceof UnlockRefusedError/);
	assert.doesNotMatch(dialog, /err\.message/);
	// Every field has a label, and the show and hide buttons a name.
	assert.equal([...dialog.matchAll(/<label htmlFor=/g)].length, 4);
	assert.equal([...dialog.matchAll(/aria-label=\{show(New)?Password \? t\("hidePassword"\) : t\("showPassword"\)\}/g)].length, 3);
});

const NO_USES = { director: null, clipping: null, contentWriting: null, svgGraphics: null };
/** A browser that holds nothing yet: no master password, no key. */
const NO_DEVICE: DeviceKeysState = {
	passwordSet: false,
	unlocked: false,
	providers: [
		{ id: "anthropic", label: "Claude", keyUrl: "https://console.anthropic.com/settings/keys", connected: false, hint: null, status: "ok", lastError: null },
		{ id: "openai", label: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", connected: false, hint: null, status: "ok", lastError: null },
		{ id: "gemini", label: "Gemini", keyUrl: "https://aistudio.google.com/app/apikey", connected: false, hint: null, status: "ok", lastError: null },
	],
	uses: NO_USES,
};
/** A Gemini key on this device, given to clip ideas. */
const deviceWith = (unlocked: boolean): DeviceKeysState => ({
	passwordSet: true,
	unlocked,
	providers: NO_DEVICE.providers.map((p) => (p.id === "gemini" ? { ...p, connected: true, hint: "7k3m" } : p)),
	uses: { ...NO_USES, clipping: { provider: "gemini", model: "gemini-kept-model" } },
});

const STATE: OwnKeysState = {
	configured: true,
	providers: [
		{ id: "anthropic", label: "Claude", keyUrl: "https://console.anthropic.com/settings/keys", connected: true, hint: "1a2b", status: "ok", lastError: null },
		{ id: "openai", label: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", connected: true, hint: "9z8y", status: "refused", lastError: "OpenAI did not accept this key." },
		{ id: "gemini", label: "Gemini", keyUrl: "https://aistudio.google.com/app/apikey", connected: false, hint: null, status: "ok", lastError: null },
	],
	uses: { director: { provider: "anthropic", model: "claude-kept-model" }, clipping: null, contentWriting: null, svgGraphics: null },
};

function inEnglish(element: ReactElement): string {
	const messages = {
		ownAiKeys: messagesFor("en"),
		editorPanelsA: JSON.parse(read("lib/i18n/messages/en/editorPanelsA.json")),
		editorMisc: JSON.parse(read("lib/i18n/messages/en/editorMisc.json")),
	};
	return renderToStaticMarkup(
		createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as never, element),
	);
}

test("an account sees each key's state, a labelled input and select, and the saved model", async () => {
	const { OwnAiKeysBody } = await import(`../${PANEL}`);
	const html = inEnglish(createElement(OwnAiKeysBody, { state: STATE, device: NO_DEVICE }));
	const account = html.slice(html.indexOf('data-own-ai-keys-place="account"'), html.indexOf('data-own-ai-keys-place="device"'));
	assert.ok(account.length > 0, "the account's keys come before the device's");
	assert.match(html, /Connected · ends in 1a2b/);
	assert.match(html, /The provider refused this key · ends in 9z8y/);
	assert.match(html, /OpenAI did not accept this key\. Paste a new key\./);
	assert.match(html, /Not connected/);
	// Where each key lives is said in a heading of its own.
	assert.match(html, /<h4 id="own-ai-keys-account"[^>]*>.*On your account<\/h4>/s);
	assert.match(html, /<h4 id="own-ai-keys-device"[^>]*>.*On this device<\/h4>/s);
	// A working key shows no input until Replace; the refused and the missing one ask for a key.
	assert.doesNotMatch(html, /id="own-ai-key-anthropic"/);
	for (const id of ["own-ai-key-openai", "own-ai-key-gemini"]) {
		assert.match(html, new RegExp(`<label[^>]*for="${id}"`), `${id} has a label`);
		assert.match(html, new RegExp(`<input[^>]*id="${id}"[^>]*type="password"|<input[^>]*type="password"[^>]*id="${id}"`), `${id} is a password input`);
	}
	for (const use of OWN_KEY_USES) {
		assert.match(html, new RegExp(`<label[^>]*for="own-ai-key-use-${use}"`), `${use} has a label`);
		assert.match(html, new RegExp(`<select[^>]*id="own-ai-key-use-${use}"`), `${use} has a select`);
	}
	assert.match(html, /Default \(Built In AI or this device\)/);
	// The saved model stays selectable before (or without) the provider's list.
	assert.match(html, /<optgroup label="Claude · on your account">.*value="account\|anthropic:claude-kept-model"/s);
	assert.match(html, /data-own-key-use="director" data-own-key-use-place="account"/);
	assert.match(html, /aria-live="polite"/);
	assert.match(html, /your plan credits are not used/);
	assert.match(html, /href="https:\/\/console\.anthropic\.com\/settings\/keys"[^>]*target="_blank"/);
});

test("the device's keys say where they live and what they cannot do, and offer a labelled input each", async () => {
	const { OwnAiKeysBody } = await import(`../${PANEL}`);
	const html = inEnglish(createElement(OwnAiKeysBody, { state: STATE, device: NO_DEVICE }));
	const device = html.slice(html.indexOf('data-own-ai-keys-place="device"'));
	assert.match(device, /Kept encrypted in this browser behind a master password\. This browser asks the provider itself, and the key is never sent to us\./);
	assert.match(device, /Works only in this browser, on this device\./);
	assert.match(device, /Works only while a tab is open and the keys are unlocked\./);
	assert.match(device, /Not used for queued work that runs when no tab is open\./);
	assert.match(device, /Saving your first key here asks you to set a master password\./);
	for (const id of ["own-ai-key-device-anthropic", "own-ai-key-device-openai", "own-ai-key-device-gemini"]) {
		assert.match(device, new RegExp(`<label[^>]*for="${id}"`), `${id} has a label`);
		assert.match(device, new RegExp(`<input[^>]*id="${id}"[^>]*type="password"|<input[^>]*type="password"[^>]*id="${id}"`), `${id} is a password input`);
	}
	assert.match(device, /Keep on this device/);
	// No vault yet: nothing to lock, unlock or reset.
	assert.doesNotMatch(device, /data-device-vault/);

	// A locked vault: the key is named by its last four characters and place, never drawn.
	const locked = inEnglish(createElement(OwnAiKeysBody, { state: STATE, device: deviceWith(false) }));
	assert.match(locked, /data-device-vault="locked"/);
	assert.match(locked, /Kept on this device · locked · ends in 7k3m/);
	assert.match(locked, />Unlock<\/button>/);
	assert.match(locked, />Forgot the password\?<\/button>/);
	assert.match(locked, /Unlock the keys on this device to see models/);
	// The device's choice is the one this browser uses, and the control says so.
	assert.match(locked, /data-own-key-use="clipping" data-own-key-use-place="device"/);
	assert.match(locked, /<optgroup label="Gemini · on this device">.*value="device\|gemini:gemini-kept-model" selected=""/s);
	assert.match(locked, /Uses the key on this device\. Works only in this browser while a tab is open\./);

	const open = inEnglish(createElement(OwnAiKeysBody, { state: STATE, device: deviceWith(true) }));
	assert.match(open, /data-device-vault="unlocked"/);
	assert.match(open, /Kept on this device · ends in 7k3m/);
	assert.match(open, />Lock<\/button>/);
	assert.match(open, />Change password<\/button>/);
	assert.doesNotMatch(open, /Forgot the password/);
});

test("with no key the uses ask for one, and a site that cannot keep keys still offers the device", async () => {
	const { OwnAiKeysBody } = await import(`../${PANEL}`);
	const none: OwnKeysState = { ...STATE, providers: STATE.providers.map((p) => ({ ...p, connected: false, hint: null, status: "ok" as const, lastError: null })), uses: NO_USES };
	const empty = inEnglish(createElement(OwnAiKeysBody, { state: none, device: NO_DEVICE }));
	assert.match(empty, /Add a key above first/);
	assert.doesNotMatch(empty, /<select/);
	const off = inEnglish(createElement(OwnAiKeysBody, { state: { ...none, configured: false }, device: NO_DEVICE }));
	assert.match(off, /This site cannot keep AI keys right now/);
	assert.doesNotMatch(off, /<select/);
	// The account takes no key; the device still does.
	assert.doesNotMatch(off, /id="own-ai-key-(anthropic|openai|gemini)"/);
	assert.equal([...off.matchAll(/<input[^>]*id="own-ai-key-device-/g)].length, 3);
});

test("a guest gets the device's keys and a short sign-up nudge, and nothing is asked of the server", async () => {
	const { setEditorSessionMode } = await import("../lib/editor/session");
	const { OwnAiKeysPanel, OwnAiKeysBody } = await import(`../${PANEL}`);
	const g = globalThis as { fetch?: unknown };
	const realFetch = g.fetch;
	let asked = 0;
	g.fetch = () => {
		asked += 1;
		return Promise.reject(new Error("no network in this test"));
	};
	setEditorSessionMode("guest");
	try {
		// Until this browser's vault has been read there is only the loading line.
		const first = inEnglish(createElement(OwnAiKeysPanel));
		assert.match(first, /Loading your keys/);
		// A guest has no account: no account section, the device's keys, the uses, and the nudge.
		const html = inEnglish(createElement(OwnAiKeysBody, { state: null, device: deviceWith(true) }));
		assert.doesNotMatch(html, /data-own-ai-keys-place="account"/);
		assert.match(html, /data-own-ai-keys-place="device"/);
		assert.match(html, /As a guest, your key is kept only on this device, behind a master password\. It is never sent to us\./);
		assert.equal([...html.matchAll(/<input[^>]*id="own-ai-key-device-/g)].length, 2, "the two providers without a key ask for one");
		for (const use of OWN_KEY_USES) assert.match(html, new RegExp(`<select[^>]*id="own-ai-key-use-${use}"`), `${use} has a select`);
		assert.match(html, /Default \(this device\)/);
		assert.doesNotMatch(html, /Built In AI or this device/);
		assert.match(html, /data-guest-signup="own-ai-keys"/);
		assert.match(html, /A key on this device keeps working either way\./);
		assert.doesNotMatch(html, /needs a free one/, "a guest is no longer told keys need an account");
		assert.equal(asked, 0);
	} finally {
		setEditorSessionMode("account");
		g.fetch = realFetch;
	}
});
