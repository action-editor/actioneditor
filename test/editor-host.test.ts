/**
 * EditorHost (packages/editor-host): where the editor runs, as one object it
 * asks instead of branching on isGuestSession().
 * The hosts wrap what the code did before, and
 * billing and telemetry are the first calls moved onto them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { getEditorHost, setEditorHost, ACCOUNT_EDITOR_HOST } from "../packages/editor-host";
import { desktopEditorHost, guestEditorHost } from "../lib/editor/hosts";
import { machineLlm, machineStt } from "../lib/desktop/machine-programs";
import { isGuestSession, setEditorSessionMode } from "../lib/editor/session";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("an account is assumed until a page says otherwise", () => {
	assert.equal(getEditorHost(), ACCOUNT_EDITOR_HOST);
	assert.equal(ACCOUNT_EDITOR_HOST.billing.hasPlan, true);
	assert.equal(ACCOUNT_EDITOR_HOST.telemetry.guestEvents, false);
});

test("the hosts say what the old guest branches did", () => {
	const site = guestEditorHost();
	assert.equal(site.kind, "guest");
	assert.equal(site.billing.hasPlan, false, "a guest has no plan or credits to read");
	assert.equal(site.telemetry.guestEvents, true, "a guest on the site reports anonymous events");
	const desktop = desktopEditorHost();
	assert.equal(desktop.kind, "desktop");
	assert.equal(desktop.telemetry.guestEvents, false, "the desktop app's offline copy has no server to tell");
	assert.ok(Object.isFrozen(site) && Object.isFrozen(site.billing), "a host cannot be changed after it is made");
});

test("only the desktop app's own copy has no site to ask, and the stores that call the site ask the host first", () => {
	assert.equal(ACCOUNT_EDITOR_HOST.site.api, true);
	assert.equal(guestEditorHost().site.api, true, "a guest on the site still reads its courses and boards");
	assert.equal(desktopEditorHost().site.api, false, "the app's own server has no /api routes");
	for (const file of [
		"packages/actioneditor-editor/training/training-store.ts",
		"packages/actioneditor-editor/community/community-store.ts",
		"packages/actioneditor-editor/stores/theme-store.ts",
	]) {
		const text = src(file);
		// The learn stores read their lists through loadLearnLists (lib/learn/sources.ts), which does the fetching.
		const requests = [text.indexOf("fetch("), text.indexOf("await loadLearnLists")].filter((at) => at >= 0);
		assert.ok(requests.length > 0, `${file} makes a request`);
		assert.ok(text.indexOf("getEditorHost().site.api") < Math.min(...requests), `${file} asks the host before its first request`);
		assert.ok(text.includes("getEditorHost().site.api"), file);
	}
});

test("setting the session mode installs the matching host, so the two never disagree", () => {
	setEditorSessionMode("guest");
	assert.ok(isGuestSession());
	assert.equal(getEditorHost().kind, "guest");
	assert.equal(getEditorHost().billing.hasPlan, false);
	setEditorSessionMode("account");
	assert.equal(getEditorHost(), ACCOUNT_EDITOR_HOST);
	setEditorHost(ACCOUNT_EDITOR_HOST);
});

test("billing and telemetry ask the host, not isGuestSession()", () => {
	for (const file of ["lib/plan/trial-meter.ts", "lib/ai-director/entitlement-gate.ts", "lib/guest/events.ts"]) {
		const text = src(file);
		assert.ok(!/isGuestSession/.test(text), `${file} no longer branches on isGuestSession()`);
		assert.match(text, /getEditorHost\(\)\.(billing|telemetry)\./, `${file} asks the host`);
	}
	assert.ok(!/isDesktopBuild/.test(src("lib/guest/events.ts")), "the desktop check lives in the host now");
});

test("every group answers what isGuestSession() did, for both hosts (step 2)", () => {
	const groups = (host: typeof ACCOUNT_EDITOR_HOST) => ({
		storage: host.storage.account,
		libraries: host.libraries.account,
		compute: host.compute.cloud,
		director: host.director.accountTools,
		sync: host.sync.account,
		billing: host.billing.hasPlan,
	});
	assert.deepEqual(Object.values(groups(ACCOUNT_EDITOR_HOST)), [true, true, true, true, true, true], "an account has everything");
	assert.equal(ACCOUNT_EDITOR_HOST.identity.promptForAccount, false, "an account is never asked to sign up");
	for (const guest of [guestEditorHost(), desktopEditorHost()]) {
		assert.deepEqual(Object.values(groups(guest)), [false, false, false, false, false, false], "a guest has none of it");
		assert.equal(guest.identity.promptForAccount, true, "a guest is asked to sign up");
		for (const group of ["storage", "libraries", "compute", "identity", "director", "sync", "machine"] as const) {
			assert.ok(Object.isFrozen(guest[group]), `the guest's ${group} cannot be changed`);
		}
	}
});

test("no editor code branches on isGuestSession() any more: the ratchet list is empty", () => {
	const listed = JSON.parse(src("test/guest-session-ratchet.json")) as { calls: Record<string, number> };
	assert.deepEqual(listed.calls, {});
});

test("the interface imports nothing of the app (React's types only, for the external host's panels)", () => {
	const imports = (src("packages/editor-host/index.ts").match(/^[ \t]*import\s.+from\s.+$/gm) ?? []).map((l) => l.trim());
	assert.deepEqual(imports, ['import type { ComponentType } from "react";']);
});

test("the theme menu's Save to my account is off for a guest even when the server never answers (the desktop app offline)", () => {
	const menu = src("packages/actioneditor-editor/editor/ThemeMenu.tsx");
	assert.match(menu, /signedIn === false \|\| \(signedIn === null && !getEditorHost\(\)\.storage\.account\)/);
});

test("the bundled desktop copy installs its own host; the site's guest keeps the guest host (step 3)", () => {
	const prev = process.env.PUBLIC_DESKTOP;
	try {
		process.env.PUBLIC_DESKTOP = "1";
		setEditorSessionMode("guest");
		assert.equal(getEditorHost().kind, "desktop");
		delete process.env.PUBLIC_DESKTOP;
		setEditorSessionMode("guest");
		assert.equal(getEditorHost().kind, "guest");
		process.env.PUBLIC_DESKTOP = "1";
		setEditorSessionMode("account");
		assert.equal(getEditorHost(), ACCOUNT_EDITOR_HOST, "signing in is an account wherever it happens");
	} finally {
		if (prev === undefined) delete process.env.PUBLIC_DESKTOP;
		else process.env.PUBLIC_DESKTOP = prev;
		setEditorHost(ACCOUNT_EDITOR_HOST);
	}
});

test("the app's language model and captions programs are used only when the host says yes", () => {
	const g = globalThis as unknown as { window?: Record<string, unknown> };
	const had = g.window;
	const llm = { start: async () => ({ ok: false as const, error: "test" }), stop: async () => true };
	const stt = { endpoint: async () => ({ ok: false as const, error: "test" }) };
	try {
		g.window = {};
		assert.equal(machineLlm(), null, "no app, no program");
		assert.equal(machineStt(), null);
		g.window = { actionEditorDesktop: { llm, stt } };
		for (const host of [ACCOUNT_EDITOR_HOST, guestEditorHost(), desktopEditorHost()]) {
			setEditorHost(host);
			assert.equal(machineLlm(), llm, `${host.kind}: models go to the app`);
			assert.equal(machineStt(), stt, `${host.kind}: captions go to the app`);
		}
		setEditorHost(Object.freeze({ ...ACCOUNT_EDITOR_HOST, machine: Object.freeze({ languageModel: false, captions: true }) }));
		assert.equal(machineLlm(), null, "a host can keep models in the tab");
		assert.equal(machineStt(), stt, "and still send captions to the app");
		setEditorHost(Object.freeze({ ...ACCOUNT_EDITOR_HOST, machine: Object.freeze({ languageModel: true, captions: false }) }));
		assert.equal(machineLlm(), llm);
		assert.equal(machineStt(), null);
	} finally {
		setEditorHost(ACCOUNT_EDITOR_HOST);
		if (had === undefined) delete g.window;
		else g.window = had;
	}
});

test("the llama backend, the download check and native captions reach the app only through the host", () => {
	for (const file of ["lib/llm/backends/desktop-llama-backend.ts", "lib/browser-ai/download-consent.ts", "lib/desktop/native-transcribe.ts"]) {
		const text = src(file);
		assert.ok(!/desktopBridge\(\)\?\.(llm|stt)\b/.test(text), `${file} does not read the program off the bridge`);
	}
});

test("isDesktopApp() is gone", () => {
	assert.ok(!/isDesktopApp/.test(src("lib/editor/session.ts")));
});
