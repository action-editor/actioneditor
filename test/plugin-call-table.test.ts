/**
 * The plugin call table (packages/actioneditor-editor/services/plugins/call-table.ts)
 * against the script plugins load (public/sdk/v1.js): no method the SDK
 * names is without a row, and the SDK and the editor's line speak the same
 * protocol. Also the samples (desktop/examples/hello and clip-list).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectPluginPackage } from "../lib/desktop/node/plugin-package";
import { PLUGIN_ACCOUNT_TOOLS } from "../lib/desktop/plugin-account";
import { PLUGIN_FIXED_PERMISSIONS, parsePluginManifestText } from "../lib/desktop/plugin-manifest";
import {
	approximateSize,
	isCallGranted,
	isPluginMethod,
	PLUGIN_CALL_LIMITS,
	PLUGIN_CALL_TABLE,
	PLUGIN_METHODS,
	PLUGIN_STAGE_BUILT,
	type PluginMethod,
	pluginCallSpec,
} from "../packages/actioneditor-editor/services/plugins/call-table";
import { pluginEditorTool } from "../packages/actioneditor-editor/services/plugins/editor-tools";
import { makePluginHandlers } from "../packages/actioneditor-editor/services/plugins/handlers";
import { type PluginCallHandlers, PluginLine } from "../packages/actioneditor-editor/services/plugins/line";
import type { PluginCommand } from "../packages/actioneditor-editor/services/plugins/rules";

const ROOT = path.resolve(import.meta.dirname, "..");
const SDK = fs.readFileSync(path.join(ROOT, "public/sdk/v1.js"), "utf8");
const HELLO = path.join(ROOT, "desktop/examples/hello");
const CLIP_LIST = path.join(ROOT, "desktop/examples/clip-list");

/** Every method name the SDK sends: all of them go through `call("…")`. */
function sdkMethods(): string[] {
	return [...new Set([...SDK.matchAll(/\bcall\(\s*"([^"]+)"/g)].map((match) => match[1]))].sort();
}

test("every method the SDK names has a row in the call table", () => {
	const methods = sdkMethods();
	assert.ok(methods.length >= 10, `the SDK's calls were not found (${methods.length})`);
	for (const method of methods) assert.ok(isPluginMethod(method), `the SDK calls "${method}", which the call table does not have`);
	// And the SDK sends nothing any other way: `post` is used by `call` alone for calls.
	assert.equal([...SDK.matchAll(/\bpost\(/g)].length, 2, "calls must go through call(): post() is defined once and used once");
});

test("the SDK offers every call this stage answers, and none it does not", () => {
	const built = PLUGIN_METHODS.filter((method) => pluginCallSpec(method).stage <= PLUGIN_STAGE_BUILT).sort();
	assert.deepEqual(sdkMethods(), built);
});

test("every row's permission is one a manifest can ask for", () => {
	for (const method of PLUGIN_METHODS) {
		const { permission, stage, timeoutMs } = pluginCallSpec(method);
		assert.ok(
			permission === null || permission === "network" || permission === "account" || (PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes(permission),
			`${method} names the permission "${permission}"`,
		);
		assert.ok([2, 3, 4, 5].includes(stage));
		if (timeoutMs !== undefined) assert.ok(timeoutMs > 0);
	}
	// Every permission but the network family gates at least one call; an account one may gate account.call's tools instead.
	for (const permission of PLUGIN_FIXED_PERMISSIONS) {
		if (Object.values(PLUGIN_ACCOUNT_TOOLS).includes(permission as never)) continue;
		// `ui.builtins` opens no call: it lets the manifest hide or replace built-in parts (test/plugin-builtins.test.ts).
		if (permission === "ui.builtins") continue;
		// `editor.presets` opens no call either: it lets the manifest add data to the editor's menus (test/plugin-contributions.test.ts).
		if (permission === "editor.presets") continue;
		assert.ok(PLUGIN_METHODS.some((method) => pluginCallSpec(method).permission === permission), `no call needs "${permission}"`);
	}
});

test("the table is what the plan says", () => {
	const needs = (method: PluginMethod) => PLUGIN_CALL_TABLE[method].permission;
	for (const method of ["info", "log", "ui.toast", "commands.register", "storage.get", "storage.set", "storage.delete"] as const) assert.equal(needs(method), null);
	for (const method of ["project.state", "project.selection", "project.onChange"] as const) assert.equal(needs(method), "project.read");
	assert.equal(needs("editor.call"), "project.write");
	assert.equal(needs("media.list"), "media.read");
	assert.equal(needs("media.add"), "media.import");
	assert.equal(needs("ui.showPanel"), "ui.panel");
	assert.equal(needs("fetch"), "network");
	assert.equal(needs("secrets.ask"), "secrets");
	assert.equal(needs("exports.onSend"), "export.receive");
	assert.equal(needs("tools.register"), "director.tools");
	assert.equal(needs("llm.chat"), "llm.local");
	// There is no way to read a key back.
	assert.equal(isPluginMethod("secrets.get"), false);
});

test("names every object has are not methods", () => {
	for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "", 5, null]) assert.equal(isPluginMethod(name), false);
});

test("a grant covers its own row and nothing else", () => {
	assert.equal(isCallGranted(null, []), true);
	assert.equal(isCallGranted("project.read", []), false);
	assert.equal(isCallGranted("project.read", ["project.write"]), false);
	assert.equal(isCallGranted("project.read", ["project.read"]), true);
	assert.equal(isCallGranted("network", ["project.read"]), false);
	assert.equal(isCallGranted("network", ["network:local:8188"]), true);
	assert.equal(isCallGranted("account", ["network:local:8188"]), false);
	assert.equal(isCallGranted("account", ["account.post"]), true);
});

test("the handlers built so far are exactly the rows of this stage", () => {
	const handlers = makePluginHandlers(fakeContext().ctx);
	const built = PLUGIN_METHODS.filter((method) => pluginCallSpec(method).stage <= PLUGIN_STAGE_BUILT).sort();
	assert.deepEqual(Object.keys(handlers).sort(), built);
});

test("approximateSize counts text, bytes and nesting, and stops at the cap", () => {
	assert.ok(approximateSize("x".repeat(100), 10_000) >= 200);
	assert.ok(approximateSize(new ArrayBuffer(5000), 10_000) >= 5000);
	assert.ok(approximateSize({ a: [1, 2, { b: "cd" }], when: new Date(0), set: new Set([1]) }, 10_000) < 200);
	assert.ok(approximateSize("x".repeat(10_000), 100) > 100);
	const loop: unknown[] = [];
	loop.push(loop);
	assert.ok(approximateSize(loop, 100) > 100);
	let deep: unknown = 1;
	for (let i = 0; i < 100; i++) deep = [deep];
	assert.ok(approximateSize(deep, 1000) > 1000);
	assert.ok(approximateSize(() => 1, 100) > 100);
	assert.ok(PLUGIN_CALL_LIMITS.maxCallBytes >= 64 * 1024);
});

// ---------------------------------------------------------------- the SDK and the line, joined

function fakeContext() {
	const saved = new Map<string, unknown>();
	const toasts: string[] = [];
	const logs: string[] = [];
	const panel: string[] = [];
	const state = { commands: [] as PluginCommand[] };
	const plugins = {
		storageGet: async (_id: string, key: string) => ({ ok: true as const, value: saved.has(key) ? saved.get(key) : null }),
		storageSet: async (_id: string, key: string, value: unknown) => {
			if (key === "full") return { ok: false as const, error: "The plugin's saved data would pass 5 MB. Delete something first." };
			saved.set(key, value);
			return { ok: true as const };
		},
		storageDelete: async (_id: string, key: string) => {
			saved.delete(key);
			return { ok: true as const };
		},
	};
	const ctx = {
		id: "com.example.hello",
		info: () => ({ id: "com.example.hello", name: "Hello", version: "1.0.0", grants: ["project.read"] }),
		bridge: { version: "0.1.0", platform: "darwin" },
		plugins,
		commands: () => state.commands,
		setCommands: (next: PluginCommand[]) => {
			state.commands = next;
		},
		emit: () => undefined,
		log: (level: string, text: string) => void logs.push(`${level}: ${text}`),
		onClose: () => undefined,
		showPanel: () => void panel.push("show"),
		hidePanel: () => void panel.push("hide"),
	} as unknown as Parameters<typeof makePluginHandlers>[0];
	return { ctx, saved, toasts, logs, panel, state };
}

/**
 * Run the real SDK against the real line. The SDK gets a stand-in `window`;
 * the two ends are joined by a stand-in port that copies each message the way
 * a MessagePort would.
 */
function join(options: { grants: string[]; handlers?: PluginCallHandlers }) {
	const fake = fakeContext();
	const refused: string[] = [];
	const listeners: Record<string, Array<(event: unknown) => void>> = {};
	const parent = {};
	const win: Record<string, unknown> = {
		parent,
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners[type] = listeners[type] ?? [];
			listeners[type].push(fn);
		},
	};
	new Function("window", "console", SDK)(win, { log: () => undefined, warn: () => undefined, error: () => undefined });
	// biome-ignore lint/suspicious/noExplicitAny: the SDK is a plain script; its shape is what these tests check
	const api = win.actionEditor as Record<string, any>;

	const pluginPort = { onmessage: null as null | ((event: { data: unknown }) => void), postMessage: (message: unknown) => deliver(() => line.receive(structuredClone(message))) };
	const deliver = (fn: () => void) => void setTimeout(fn, 0);
	let ready = 0;
	const line: PluginLine = new PluginLine({
		grants: () => options.grants,
		handlers: { ...makePluginHandlers(fake.ctx), "ui.toast": (params) => void fake.toasts.push((params as { text: string }).text), "project.state": () => ({ tracks: [{ clips: [{}, {}] }, { clips: [{}] }] }), "project.selection": () => [], "project.onChange": () => null, ...options.handlers },
		post: (message) => {
			const copy = structuredClone(message);
			deliver(() => pluginPort.onmessage?.({ data: copy }));
		},
		refused: (text) => void (text && refused.push(text)),
		ready: () => void ready++,
	});
	const init = (source: unknown = parent) => {
		for (const fn of listeners.message ?? []) fn({ source, data: { type: "init" }, ports: [pluginPort] });
	};
	return { api, line, init, refused, isReady: () => ready, ...fake };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test("SDK: the shape plugins are promised", () => {
	const { api } = join({ grants: [] });
	assert.equal(api.apiVersion, 1);
	for (const [group, names] of Object.entries({
		ui: ["toast", "showPanel", "hidePanel", "onPanelChange", "panelShown"],
		commands: ["register", "unregister"],
		storage: ["get", "set", "delete"],
		project: ["state", "selection", "onChange"],
		editor: ["call"],
		media: ["list", "open", "add"],
	})) {
		for (const name of names) assert.equal(typeof api[group][name], "function", `${group}.${name}`);
	}
	assert.equal(typeof api.info, "function");
	assert.equal(typeof api.log, "function");
	assert.equal(typeof api.log.error, "function");
	assert.ok(Object.isFrozen(api) && Object.isFrozen(api.storage) && Object.isFrozen(api.editor) && Object.isFrozen(api.media));
});

test("SDK: calls made before the line arrives wait for it, then are answered", async () => {
	const { api, init, isReady } = join({ grants: [] });
	const early = api.info();
	await tick();
	assert.equal(isReady(), 0);
	init();
	const info = await early;
	assert.equal(isReady(), 1);
	assert.equal(info.apiVersion, 1);
	assert.deepEqual(info.plugin, { id: "com.example.hello", name: "Hello", version: "1.0.0" });
	assert.deepEqual(info.permissions, ["project.read"]);
	await api.ready;
});

test("SDK: a port from anywhere but the editor's page is not taken, and the line is taken once", async () => {
	const { api, init, isReady } = join({ grants: [] });
	init({ not: "the parent" });
	await tick();
	assert.equal(isReady(), 0);
	init();
	init();
	await api.info();
	assert.equal(isReady(), 1);
});

test("SDK: storage, toast and log reach the editor", async () => {
	const { api, init, saved, toasts, logs } = join({ grants: [] });
	init();
	assert.equal(await api.storage.get("runs"), null);
	await api.storage.set("runs", 2);
	assert.equal(await api.storage.get("runs"), 2);
	await api.storage.delete("runs");
	assert.equal(saved.has("runs"), false);
	await assert.rejects(api.storage.set("full", 1), (err: Error & { code?: string }) => err.code === "failed" && /5 MB/.test(err.message));
	await api.ui.toast("hello there");
	assert.deepEqual(toasts, ["hello there"]);
	api.log("counted", 3, { clips: true });
	api.log.error(new Error("bad"));
	await tick();
	assert.equal(logs[0], 'info: counted 3 {"clips":true}');
	assert.match(logs[1], /^error: Error: bad/);
});

test("SDK: a call without its grant is rejected with code 'refused', and the editor logs it", async () => {
	const { api, init, refused } = join({ grants: [] });
	init();
	await assert.rejects(api.project.state(), (err: Error & { code?: string }) => err.code === "refused" && /project\.read/.test(err.message));
	await assert.rejects(api.project.onChange(() => undefined), (err: Error & { code?: string }) => err.code === "refused");
	assert.equal(refused.length, 2);
	assert.match(refused[0], /^refused project\.state/);
});

test("SDK: a registered command runs when the editor asks, and its error comes back", async () => {
	const { api, init, line, state } = join({ grants: ["project.read"] });
	init();
	let clips = -1;
	await api.commands.register("count", "Count the clips", async () => {
		const project = await api.project.state();
		clips = project.tracks.reduce((n: number, track: { clips: unknown[] }) => n + track.clips.length, 0);
	});
	await api.commands.register("broken", "Broken", () => {
		throw new Error("no good");
	});
	assert.deepEqual(state.commands, [
		{ id: "count", label: "Count the clips" },
		{ id: "broken", label: "Broken" },
	]);
	await line.request("command", { id: "count" }, 1000);
	assert.equal(clips, 3);
	await assert.rejects(line.request("command", { id: "broken" }, 1000), /no good/);
	await assert.rejects(line.request("command", { id: "never" }, 1000), /no command/);
	await api.commands.unregister("broken");
	assert.deepEqual(state.commands, [{ id: "count", label: "Count the clips" }]);
	await assert.rejects(line.request("command", { id: "broken" }, 1000), /no command/);
	await assert.rejects(api.commands.register("x", "X"), TypeError);
});

test("SDK: it answers a ping, and hears project changes until told to stop", async () => {
	const { api, init, line } = join({ grants: ["project.read"] });
	init();
	assert.equal(await line.request("ping", null, 1000), null);
	let heard = 0;
	const stop = await api.project.onChange(() => heard++);
	const second = await api.project.onChange(() => heard++);
	line.emit("project.change");
	await tick();
	assert.equal(heard, 2);
	stop();
	line.emit("project.change");
	await tick();
	assert.equal(heard, 3);
	second();
});

test("SDK: the panel is asked for over the line, and the page hears when it is shown and closed", async () => {
	const without = join({ grants: [] });
	without.init();
	await assert.rejects(without.api.ui.showPanel(), (err: Error & { code?: string }) => err.code === "refused" && /ui\.panel/.test(err.message));
	assert.deepEqual(without.panel, []);

	const { api, init, line, panel } = join({ grants: ["ui.panel"] });
	init();
	const heard: boolean[] = [];
	const stop = api.ui.onPanelChange((shown: boolean) => heard.push(shown));
	assert.equal(api.ui.panelShown(), false);
	await api.ui.showPanel();
	assert.deepEqual(panel, ["show"]);
	line.emit("panel", { shown: true });
	await tick();
	assert.equal(api.ui.panelShown(), true);
	await api.ui.hidePanel();
	line.emit("panel", { shown: false });
	await tick();
	assert.deepEqual(panel, ["show", "hide"]);
	assert.deepEqual(heard, [true, false]);
	stop();
	line.emit("panel", { shown: true });
	await tick();
	assert.deepEqual(heard, [true, false]);
	assert.throws(() => api.ui.onPanelChange("no"), TypeError);
});

test("SDK: editor.call and media calls carry their parameters, a Blob included", async () => {
	const seen: unknown[] = [];
	const { api, init } = join({
		grants: ["project.write", "media.read", "media.import"],
		handlers: {
			"editor.call": (params) => {
				seen.push(params);
				return { clipId: "c1" };
			},
			"media.list": () => [{ id: "m1", name: "a.mp4", kind: "video", size: 5, duration: 1, width: 2, height: 2 }],
			"media.open": (params) => ({ ...(params as object), blob: new Blob(["abc"], { type: "video/mp4" }), handle: "h1" }),
			"media.add": (params) => {
				seen.push(params);
				return { id: "m2", name: (params as { name: string }).name, kind: "image" };
			},
		},
	});
	init();
	assert.deepEqual(await api.editor.call("editor_add_text", { text: "Hi" }), { clipId: "c1" });
	await api.editor.call("editor_state");
	assert.deepEqual(seen, [
		{ tool: "editor_add_text", args: { text: "Hi" } },
		{ tool: "editor_state", args: {} },
	]);
	assert.equal((await api.media.list())[0].id, "m1");
	const opened = await api.media.open("m1");
	assert.equal(opened.id, "m1");
	assert.ok(opened.blob instanceof Blob);
	assert.equal(await opened.blob.text(), "abc");
	const added = await api.media.add({ name: "cover.png", blob: new Blob([new Uint8Array(2 * 1024 * 1024)]) });
	assert.deepEqual(added, { id: "m2", name: "cover.png", kind: "image" });
	const sent = (seen as unknown[])[2] as { name: string; blob: Blob };
	// Larger than a call may be: a Blob is a reference, and is not counted as bytes on the line.
	assert.equal(sent.blob.size, 2 * 1024 * 1024);
});

test("a Blob is left out of a call's size only where the row says so", () => {
	const blob = new Blob([new Uint8Array(4096)]);
	assert.ok(approximateSize({ blob }, 1024) > 1024);
	assert.ok(approximateSize({ blob }, 1024, { blobs: false }) < 1024);
	const rows = PLUGIN_METHODS.filter((method) => (pluginCallSpec(method) as { blobs?: boolean }).blobs);
	// A file to import, the body of a request, and a file saved to the account: all go by reference.
	assert.deepEqual(rows, ["media.add", "fetch", "account.files.save"]);
});

// ---------------------------------------------------------------- the hello sample

test("hello: its manifest is one the app accepts, and asks for project.read alone", () => {
	const parsed = parsePluginManifestText(fs.readFileSync(path.join(HELLO, "plugin.json"), "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.equal(parsed.manifest.id, "com.example.hello");
	assert.deepEqual(parsed.manifest.permissions, ["project.read"]);
	assert.equal(parsed.manifest.main, "index.html");
	const page = fs.readFileSync(path.join(HELLO, "index.html"), "utf8");
	assert.ok(page.indexOf('src="/sdk/v1.js"') > 0 && page.indexOf('src="/sdk/v1.js"') < page.indexOf('src="main.js"'), "the SDK loads before main.js");
});

test("hello: it uses only calls the SDK has", () => {
	const main = fs.readFileSync(path.join(HELLO, "main.js"), "utf8");
	const { api } = join({ grants: [] });
	const used = [...new Set([...main.matchAll(/actionEditor((?:\.[A-Za-z]+)+)\(/g)].map((match) => match[1].slice(1)))];
	assert.ok(used.includes("project.state") && used.includes("storage.set") && used.includes("ui.toast") && used.includes("commands.register"));
	for (const name of used) {
		const found = name.split(".").reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], api);
		assert.equal(typeof found, "function", `main.js calls actionEditor.${name}, which the SDK does not have`);
	}
});

test("hello: packed by scripts/desktop/pack-example.mjs, it is a package the app accepts", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-pack-"));
	try {
		const out = path.join(dir, "hello.aeplugin");
		execFileSync(process.execPath, [path.join(ROOT, "scripts/desktop/pack-example.mjs"), HELLO, out], { stdio: "pipe" });
		const inspected = await inspectPluginPackage(new Uint8Array(fs.readFileSync(out)));
		assert.ok(inspected.ok, inspected.ok ? "" : inspected.error);
		assert.equal(inspected.manifest.id, "com.example.hello");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- the clip-list sample

test("clip-list: its manifest is one the app accepts: a panel, a command, and the four permissions it uses", () => {
	const parsed = parsePluginManifestText(fs.readFileSync(path.join(CLIP_LIST, "plugin.json"), "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.equal(parsed.manifest.id, "com.example.clip-list");
	assert.deepEqual(parsed.manifest.permissions, ["project.read", "project.write", "media.read", "ui.panel"]);
	assert.equal(parsed.manifest.contributes.panel?.label, "Clips");
	assert.deepEqual(parsed.manifest.contributes.commands, [{ id: "show", label: "Show the clip list" }]);
	const page = fs.readFileSync(path.join(CLIP_LIST, "index.html"), "utf8");
	assert.ok(page.indexOf('src="/sdk/v1.js"') > 0 && page.indexOf('src="/sdk/v1.js"') < page.indexOf('src="main.js"'), "the SDK loads before main.js");
	// A plugin's page may load its own files only: no inline script or style to be refused by its policy.
	assert.ok(!/<script(?![^>]*\bsrc=)|<style|\son[a-z]+=/.test(page), "no inline script, style or handler");
});

test("clip-list: it uses only calls the SDK has, and a tool that is open to plugins", () => {
	const main = fs.readFileSync(path.join(CLIP_LIST, "main.js"), "utf8");
	const { api } = join({ grants: [] });
	const used = [...new Set([...main.matchAll(/actionEditor((?:\.[A-Za-z]+)+)\(/g)].map((match) => match[1].slice(1)))];
	for (const name of ["project.state", "project.onChange", "editor.call", "media.list", "ui.showPanel", "commands.register"]) assert.ok(used.includes(name), `main.js uses ${name}`);
	for (const name of used) {
		const found = name.split(".").reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], api);
		assert.equal(typeof found, "function", `main.js calls actionEditor.${name}, which the SDK does not have`);
	}
	const tools = [...main.matchAll(/editor\.call\(\s*"([^"]+)"/g)].map((match) => match[1]);
	// A file is placed by its id in the library: the sample never passes an address.
	assert.deepEqual(tools, ["editor_add_text", "editor_add_media", "editor_add_media"]);
	assert.ok(!/\b(src|url)\s*:/.test(main), "no address in an editor.call");
	for (const tool of tools) assert.ok(pluginEditorTool(tool)?.edits, `${tool} is open to plugins`);
});

test("clip-list: packed by scripts/desktop/pack-example.mjs, it is a package the app accepts", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-pack-"));
	try {
		const out = path.join(dir, "clip-list.aeplugin");
		execFileSync(process.execPath, [path.join(ROOT, "scripts/desktop/pack-example.mjs"), CLIP_LIST, out], { stdio: "pipe" });
		const inspected = await inspectPluginPackage(new Uint8Array(fs.readFileSync(out)));
		assert.ok(inspected.ok, inspected.ok ? "" : inspected.error);
		assert.equal(inspected.manifest.id, "com.example.clip-list");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
