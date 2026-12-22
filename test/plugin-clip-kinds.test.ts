/**
 * Clip kinds a desktop plugin draws (docs/PLUGINS.md, `clips.kinds`): the
 * manifest's `contributes.clipKinds`, the kind the editor registers when the
 * page calls `clips.onRender`, and how it asks the page for each frame.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { getClipKind, listClipKinds, normalizeClipData } from "../packages/actioneditor-core/src/plugins/registry";
import { parsePluginManifest, pluginClipKindId } from "../lib/desktop/plugin-manifest";
import {
	PLUGIN_CLIP_MAX_SIDE,
	PLUGIN_CLIP_RENDER_MS,
	type PluginClipFrameRequest,
	pluginClipKind,
	pluginClipKindsOf,
	registerPluginClipKind,
} from "../packages/actioneditor-editor/services/plugins/clip-kinds";
import { pluginCallSpec } from "../packages/actioneditor-editor/services/plugins/call-table";
import { readSource } from "./helpers/read-source";

/** Node has no ImageBitmap: a stand-in the kind accepts as one. */
class FakeBitmap {
	closed = false;
	constructor(
		readonly width: number,
		readonly height: number,
	) {}
	close() {
		this.closed = true;
	}
}
(globalThis as Record<string, unknown>).ImageBitmap = FakeBitmap;

const meter = () => ({
	id: "progress",
	label: "Progress bar",
	fields: [
		{ key: "fill", type: "color", label: "Fill", default: "#ff8800" },
		{ key: "track", type: "color", label: "Track", default: "#00000040", allowNone: true },
		{ key: "steps", type: "number", label: "Steps", default: 10, min: 1, max: 100 },
		{ key: "shape", type: "choice", label: "Shape", default: "bar", options: [{ value: "bar", label: "Bar" }, { value: "ring", label: "Ring" }] },
	],
	defaultDuration: 8,
	defaultScale: { x: 0.8, y: 0.06 },
});

const manifest = (kinds: unknown[], permissions = ["clips.kinds"]) => ({
	id: "com.example.meter",
	name: "Meter",
	version: "1.0.0",
	apiVersion: 1,
	author: "Example Co",
	main: "index.html",
	permissions,
	contributes: { clipKinds: kinds },
});

function refused(json: unknown, why: RegExp) {
	const parsed = parsePluginManifest(json);
	assert.ok(!parsed.ok, "accepted");
	assert.match(parsed.ok ? "" : parsed.error, why);
}

test("a plugin.json may declare clip kinds, behind the clips.kinds permission", () => {
	const parsed = parsePluginManifest(manifest([meter()]));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	const kind = parsed.ok ? parsed.manifest.contributes.clipKinds?.[0] : undefined;
	assert.equal(kind?.version, 1, "version 1 when left out");
	assert.equal(kind?.fields.length, 4);
	assert.deepEqual(kind?.defaultScale, { x: 0.8, y: 0.06 });
	refused(manifest([meter()], []), /adds a clip kind and has not asked for the "clips\.kinds" permission/);
	assert.equal(pluginCallSpec("clips.onRender").permission, "clips.kinds");
});

test("the project's kind id names the plugin, and may not run past the registry's 80 characters", () => {
	assert.equal(pluginClipKindId("com.example.meter", "progress"), "plugin-com-example-meter/progress");
	const long = { ...manifest([{ ...meter(), id: "a".repeat(32) }]), id: `com.${"b".repeat(40)}.meter` };
	refused(long, /too long together/);
});

test("each setting is checked: its type, its default, and only the fields its type takes", () => {
	const kindWith = (field: Record<string, unknown>) => manifest([{ ...meter(), fields: [field] }]);
	refused(kindWith({ key: "n", type: "number", label: "N", default: 200, min: 0, max: 100 }), /default of "n".*outside its min and max/);
	refused(kindWith({ key: "n", type: "number", label: "N", default: 1, min: 5, max: 1 }), /min of "n".*above its max/);
	refused(kindWith({ key: "t", type: "text", label: "T", default: "x", min: 1 }), /has "min", which a text setting does not take/);
	refused(kindWith({ key: "c", type: "color", label: "C", default: "orange" }), /must be a colour/);
	refused(kindWith({ key: "s", type: "choice", label: "S", default: "nope", options: [{ value: "a", label: "A" }] }), /must be one of its choices/);
	refused(kindWith({ key: "s", type: "slider", label: "S", default: 1 }), /type "slider"/);
	refused(kindWith({ key: "1bad", type: "boolean", label: "B", default: true }), /not a usable key/);
	refused(manifest([meter(), meter()]), /listed twice/);
	refused(manifest([{ ...meter(), defaultScale: { x: 2, y: 0.1 } }]), /above 0 and at most 1/);
});

test("a tool server cannot add one: it has no page to draw with", () => {
	refused(
		{
			id: "com.example.tools",
			name: "Tools",
			version: "1.0.0",
			apiVersion: 1,
			author: "Example Co",
			permissions: ["network:mcp.example.com", "clips.kinds"],
			contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp" }], clipKinds: [meter()] },
		},
		/cannot add commands, a panel, export destinations or clip kinds|cannot use the "clips\.kinds" permission/,
	);
});

function spec() {
	const parsed = parsePluginManifest(manifest([meter()]));
	assert.ok(parsed.ok);
	return parsed.manifest.contributes.clipKinds?.[0] as NonNullable<typeof parsed.manifest.contributes.clipKinds>[number];
}

function host(answer: (frame: PluginClipFrameRequest, timeoutMs: number) => unknown) {
	const asked: { frame: PluginClipFrameRequest; timeoutMs: number }[] = [];
	const logs: string[] = [];
	let allowed = true;
	return {
		asked,
		logs,
		revoke: () => {
			allowed = false;
		},
		host: {
			allowed: () => allowed,
			request: async (frame: PluginClipFrameRequest, timeoutMs: number) => {
				asked.push({ frame, timeoutMs });
				return answer(frame, timeoutMs);
			},
			log: (_level: "warn" | "error", text: string) => logs.push(text),
		},
	};
}

const clip = (data: Record<string, unknown> = {}) =>
	({ id: "c1", type: "plugin", kind: "plugin-com-example-meter/progress", v: 1, data, trackId: "g", startTime: 2, duration: 8, transform: {} }) as never;

test("the editor's kind: the manifest's settings and defaults, and strict, so a failed frame never leaves a gap", () => {
	const kind = pluginClipKind("com.example.meter", spec(), host(() => null).host);
	assert.equal(kind.kind, "plugin-com-example-meter/progress");
	assert.equal(kind.label, "Progress bar");
	assert.equal(kind.strict, true);
	assert.ok(kind.fields.every((field) => !("default" in field)), "the registry's fields carry no default");
	assert.deepEqual(kind.defaults(), { fill: "#ff8800", track: "#00000040", steps: 10, shape: "bar" });
	assert.equal(kind.naturalDuration?.({}), 8);
	assert.deepEqual(normalizeClipData(kind, { steps: 500, shape: "hex", extra: 1 }), { steps: 100, shape: "bar", extra: 1, fill: "#ff8800", track: "#00000040" });
});

test("each frame is asked of the page: its settings, the clip's own time, the size; a picture comes back", async () => {
	const bitmap = new FakeBitmap(320, 24);
	const h = host(() => bitmap);
	const kind = pluginClipKind("com.example.meter", spec(), h.host);
	const out = await kind.render(clip({ fill: "#00ff00" }), 5, 320.4, 23.6, { frameWidth: 1920, frameHeight: 1080, mode: "preview" });
	assert.equal(out, bitmap as unknown);
	assert.deepEqual(h.asked[0].frame, {
		id: "progress",
		clipId: "c1",
		data: { fill: "#00ff00" },
		time: 5,
		localTime: 3,
		duration: 8,
		width: 320,
		height: 24,
		frameWidth: 1920,
		frameHeight: 1080,
		mode: "preview",
	});
	assert.equal(h.asked[0].timeoutMs, PLUGIN_CLIP_RENDER_MS.preview);
	await kind.render(clip(), 5, 10, 10, { frameWidth: 1920, frameHeight: 1080, mode: "export" });
	assert.equal(h.asked[1].timeoutMs, PLUGIN_CLIP_RENDER_MS.export);
});

test("a bad answer draws nothing and is written down once; too big a picture is let go", async () => {
	const answers: unknown[] = [{ not: "a picture" }, "text", new FakeBitmap(PLUGIN_CLIP_MAX_SIDE + 1, 10)];
	const h = host(() => answers.shift());
	const kind = pluginClipKind("com.example.meter", spec(), h.host);
	const env = { frameWidth: 100, frameHeight: 100, mode: "preview" as const };
	assert.equal(await kind.render(clip(), 3, 10, 10, env), null);
	assert.equal(await kind.render(clip(), 3, 10, 10, env), null);
	assert.equal(h.logs.length, 1, "one line, not one a frame");
	const huge = new FakeBitmap(PLUGIN_CLIP_MAX_SIDE + 1, 10);
	const h2 = host(() => huge);
	assert.equal(await pluginClipKind("com.example.meter", spec(), h2.host).render(clip(), 3, 10, 10, env), null);
	assert.ok(huge.closed);
});

test("a page that fails: nothing in the preview, an error in an export; nothing asked once the permission is gone", async () => {
	const h = host(() => {
		throw new Error("The plugin did not answer.");
	});
	const kind = pluginClipKind("com.example.meter", spec(), h.host);
	assert.equal(await kind.render(clip(), 3, 10, 10, { frameWidth: 100, frameHeight: 100, mode: "preview" }), null);
	await assert.rejects(kind.render(clip(), 3, 10, 10, { frameWidth: 100, frameHeight: 100, mode: "export" }), /did not answer/);
	h.revoke();
	const before = h.asked.length;
	assert.equal(await kind.render(clip(), 3, 10, 10, { frameWidth: 100, frameHeight: 100, mode: "export" }), null);
	assert.equal(h.asked.length, before);
});

test("clips.onRender registers the kind until the page closes; a reloaded page replaces it", () => {
	const specs = [spec()];
	const id = "plugin-com-example-meter/progress";
	assert.throws(() => registerPluginClipKind("com.example.meter", specs, { id: "other" }, host(() => null).host), /needs the id of one of the "clipKinds"/);
	const remove = registerPluginClipKind("com.example.meter", specs, { id: "progress" }, host(() => null).host);
	const first = getClipKind(id);
	assert.ok(first && listClipKinds().includes(first));
	assert.deepEqual(pluginClipKindsOf("com.example.meter"), [id]);
	const removeAgain = registerPluginClipKind("com.example.meter", specs, { id: "progress" }, host(() => null).host);
	assert.notEqual(getClipKind(id), first, "the new page's kind took its place");
	remove();
	assert.ok(getClipKind(id), "the old page closing does not take out the new page's kind");
	removeAgain();
	assert.equal(getClipKind(id), undefined, "gone with its page: its clips are now a missing kind");
	assert.deepEqual(pluginClipKindsOf("com.example.meter"), []);
});

test("the export stops on a strict kind's failed frame, with the kind and the time", () => {
	const engine = readFileSync(new URL("../packages/actioneditor-core/src/video/video-engine.ts", import.meta.url), "utf8");
	assert.match(engine, /if \(kind\.strict\) \{[\s\S]{0,200}could not draw the frame at/);
});

test("the SDK answers clip.render with the picture moved, not copied", () => {
	const sdk = readFileSync(new URL("../public/sdk/v1.js", import.meta.url), "utf8");
	assert.match(sdk, /message\.event === "clip\.render"/);
	assert.match(sdk, /port\.postMessage\(\{ res: req, result: bitmap \}, \[bitmap\]\)/);
	assert.match(sdk, /onRender: \(id, fn\) =>/);
});

test("a clip whose plugin is off keeps its kind's name and says which plugin to start", async () => {
	const { pluginClipKindName, rememberPluginClipKindNames } = await import(
		"../packages/actioneditor-editor/services/plugins/clip-kind-names"
	);
	const listed = [{ id: "com.example.meter", name: "Meter", contributes: { clipKinds: [{ id: "progress", label: "Progress bar" }] } }];
	rememberPluginClipKindNames(listed);
	const id = pluginClipKindId("com.example.meter", "progress");
	assert.deepEqual(pluginClipKindName(id), { label: "Progress bar", plugin: "Meter" }, "the same id the editor registers");
	assert.equal(pluginClipKindName("builtin/countdown"), null);
	rememberPluginClipKindNames([]);
	assert.equal(pluginClipKindName(id), null, "a removed plugin is forgotten: its clips say not installed");
	const broker = readFileSync(new URL("../packages/actioneditor-editor/services/plugins/broker.ts", import.meta.url), "utf8");
	assert.match(broker, /rememberPluginClipKindNames\(list\)/, "read from every plugin the app lists, on or off");
	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.match(preview, /t\("missingClipKindPluginOff", \{ kind: named\.label, plugin: named\.plugin \}\)/);
	const row = readFileSync(new URL("../packages/actioneditor-editor/editor/timeline/ShapeClipComponent.tsx", import.meta.url), "utf8");
	assert.match(row, /t\("missingKindPluginOff", \{ kind: pluginOff\.label, plugin: pluginOff\.plugin \}\)/);
});
