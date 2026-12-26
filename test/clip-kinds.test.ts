/**
 * Clip kinds: new kinds of timeline clip behind one
 * registered interface. What has to hold:
 *
 *   1. The registry refuses a malformed or duplicate kind and tells listeners.
 *   2. A clip's `data` is checked against the kind's fields on write, kept
 *      within the kind's byte budget, and upgraded from an older version.
 *   3. A clip whose kind is not installed survives load and save byte for byte
 *      (an older editor must not erase what it cannot draw).
 *   4. Export refuses a project with such a clip rather than writing a hole.
 *   5. The countdown, the first kind written only against the interface,
 *      shows the right number at every moment.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { GraphicsEngine } from "../packages/actioneditor-core/src/graphics/graphics-engine";
import type { PluginClip } from "../packages/actioneditor-core/src/graphics/types";
import { lottieAsPluginClip, pluginClipAsLottie } from "../packages/actioneditor-core/src/plugins/lottie-envelope";
import {
	clipDataProblem,
	getClipKind,
	isClipKindId,
	listClipKinds,
	missingClipKinds,
	normalizeClipData,
	onClipKindsChanged,
	registerClipKind,
	unregisterClipKind,
	upgradeClipData,
} from "../packages/actioneditor-core/src/plugins/registry";
import type { PluginClipKind } from "../packages/actioneditor-core/src/plugins/types";
import {
	COUNTDOWN_CLIP_KIND,
	type CountdownData,
	countdownClipKind,
	countdownText,
} from "../packages/actioneditor-editor/plugins/builtin/countdown";
import { buildExtensionsFromEngines } from "../lib/editor/ext-sync";
import { ENGINE_ROW_TYPE } from "../lib/editor/engine-clips-reopen";
import { readSource } from "./helpers/read-source";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const transform = {
	position: { x: 0.5, y: 0.5 },
	scale: { x: 0.3, y: 0.2 },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
};

const clip = <D>(over: Partial<PluginClip<D>> & Pick<PluginClip<D>, "kind" | "data">): PluginClip<D> => ({
	id: "plugin-0001",
	type: "plugin",
	trackId: "track-g-1",
	startTime: 1,
	duration: 10,
	transform,
	keyframes: [],
	v: 1,
	...over,
});

/** A kind at version 2 whose v1 data called `seconds` `count`. */
const probe: PluginClipKind<{ seconds: number; label: string; on: boolean; tone: string; mode: string }> = {
	kind: "test/probe",
	version: 2,
	label: "Probe",
	hostTrack: "graphics",
	fields: [
		{ key: "seconds", type: "number", label: "Seconds", min: 1, max: 60 },
		{ key: "label", type: "text", label: "Label", maxLength: 5 },
		{ key: "on", type: "boolean", label: "On" },
		{ key: "tone", type: "color", label: "Tone" },
		{ key: "mode", type: "choice", label: "Mode", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
	],
	defaults: () => ({ seconds: 5, label: "", on: false, tone: "#ffffff", mode: "a" }),
	migrate: (data) => {
		const old = (data ?? {}) as { count?: number };
		return { seconds: old.count ?? 5, label: "", on: false, tone: "#ffffff", mode: "a" };
	},
	budgetBytes: 200,
	render: async () => null,
};

test("the registry takes well-formed kinds once and tells listeners", () => {
	assert.ok(isClipKindId("builtin/countdown"));
	assert.ok(!isClipKindId("countdown"), "an id needs an owner");
	assert.ok(!isClipKindId("Builtin/Countdown"), "lowercase only");

	let changes = 0;
	const stop = onClipKindsChanged(() => changes++);
	registerClipKind(probe);
	registerClipKind(probe);
	assert.equal(changes, 1, "the same kind twice is one registration");
	assert.throws(() => registerClipKind({ ...probe }), /already/i, "another kind under a taken id is refused");
	assert.throws(() => registerClipKind({ ...probe, kind: "nope" as never }), Error, "a malformed id is refused");
	assert.equal(getClipKind("test/probe"), probe);
	assert.ok(listClipKinds().includes(probe));
	assert.ok(unregisterClipKind("test/probe"));
	assert.equal(getClipKind("test/probe"), undefined);
	assert.equal(changes, 2);
	stop();
});

test("data is checked against the fields, kept within budget and upgraded", () => {
	const data = normalizeClipData(probe, {
		seconds: 900,
		label: "too long a label",
		on: "yes",
		tone: "red",
		mode: "z",
		future: { kept: true },
	});
	assert.equal(data.seconds, 60, "numbers are clamped");
	assert.equal(data.label, "too l", "text is cut to its length");
	assert.equal(data.on, false, "a wrong type falls back to the default");
	assert.equal(data.tone, "#ffffff", "a colour must be a hex colour");
	assert.equal(data.mode, "a", "a choice must be one of its options");
	assert.deepEqual((data as Record<string, unknown>).future, { kept: true }, "unknown keys survive");

	assert.equal(clipDataProblem(probe, data), null);
	assert.match(clipDataProblem(probe, { blob: "x".repeat(400) }) ?? "", /bytes/, "over budget is refused");

	const old = clip({ kind: "test/probe", v: 1, data: { count: 12 } as never });
	const up = upgradeClipData(probe, old);
	assert.equal(up.v, 2);
	assert.equal(up.data.seconds, 12, "migrate carries v1 data forward");
	const newer = clip({ kind: "test/probe", v: 3, data: { anything: 1 } as never });
	assert.equal(upgradeClipData(probe, newer), newer, "data from a newer version is not ours to change");
});

test("a clip whose kind is missing is kept byte for byte through load and save", () => {
	const foreign = clip({ id: "plugin-f", kind: "acme/confetti", v: 7, data: { burst: [1, 2, 3], hue: "#ff0" } });
	const mine = clip({ id: "plugin-c", kind: COUNTDOWN_CLIP_KIND, data: countdownClipKind.defaults() });
	assert.deepEqual(missingClipKinds([foreign, mine, foreign]), ["acme/confetti", COUNTDOWN_CLIP_KIND].filter((k) => !getClipKind(k)));

	const engine = new GraphicsEngine();
	engine.loadPluginClips([foreign, mine, { id: "broken" } as never]);
	assert.equal(engine.getAllPluginClips().length, 2, "a malformed entry is skipped, not loaded");

	const ext = buildExtensionsFromEngines({ graphicsEngine: engine as never, project: {} });
	const saved = ext.pluginClips as unknown as PluginClip[];
	assert.deepEqual(
		JSON.parse(JSON.stringify(saved.find((c) => c.id === "plugin-f"))),
		JSON.parse(JSON.stringify(foreign)),
		"the foreign clip is written back exactly",
	);

	// An editor with no graphics engine yet keeps the project's copy.
	const carried = buildExtensionsFromEngines({ project: { pluginClips: [foreign] } as never });
	assert.deepEqual(carried.pluginClips, [foreign]);

	// And it goes back on a graphics row when the template is opened.
	assert.equal(ENGINE_ROW_TYPE.pluginClips, "graphics");
});

test("export refuses a project with a clip it cannot draw", () => {
	const engine = src("packages/actioneditor-core/src/export/export-engine.ts");
	const calls = engine.match(/this\.missingClipKindError\(project\)/g) ?? [];
	assert.ok(calls.length >= 4, "video, GIF, image sequence and still all refuse");
	assert.match(engine, /"MISSING_CLIP_KIND"/);
	assert.match(engine, /filter\(\(t\) => t\.hidden\)/, "a hidden row's clips do not block export");
	assert.match(
		src("packages/actioneditor-core/src/export/copy-join-plan.ts"),
		/pluginClips/,
		"Fast export must not copy footage under a clip-kind clip",
	);
	assert.match(
		src("packages/actioneditor-editor/editor/Toolbar.tsx"),
		/exportRun\.missingClipKind/,
		"the refusal is said in the person's language",
	);
});

test("a new clip of a kind gets its own row, size and name", () => {
	assert.deepEqual(countdownClipKind.defaultScale, { x: 0.3, y: 0.2 }, "the countdown is a box, not the whole frame");
	assert.match(
		countdownClipKind.defaults().background,
		/^#[0-9a-f]{6}(?!00)[0-9a-f]{2}$/i,
		"and has a visible backdrop, so white digits read on a white picture",
	);
	assert.match(
		readSource("packages/actioneditor-editor/stores/project-store.ts"),
		/kind\.defaultScale \? \{ scale: \{ \.\.\.kind\.defaultScale \} \}/,
		"createPluginClip sizes a new clip from its kind",
	);
	const panel = src("packages/actioneditor-editor/editor/GraphicsLibraryPanel.tsx");
	assert.match(panel, /ensureTrack\("graphics", startTime, duration\)/, "the panel places a clip on a row with room");
	assert.match(
		src("packages/actioneditor-editor/editor/InspectorPanel.tsx"),
		/clipKindText\.label\(pluginKindId\)/,
		"the inspector names the clip by its kind, not its id",
	);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /getPluginClip\(clipId\)\) return "plugin"/, "every tool finds a clip-kind clip");
	assert.match(ops, /installed: Boolean\(getClipKind\(pluginClip\.kind\)\)/, "and says whether its kind is here");
	assert.match(
		src("packages/actioneditor-editor/editor/timeline/ShapeClipComponent.tsx"),
		/rgba\(128,128,128,0\.28\)/,
		"the not-installed hatch shows in light and dark themes",
	);
});

test("Lottie rides the envelope and back unchanged", () => {
	const lottie = {
		id: "lottie-1",
		type: "lottie" as const,
		trackId: "track-g-1",
		startTime: 0,
		duration: 2,
		transform,
		keyframes: [],
		loop: false,
		playbackRate: 1.5,
		url: "https://example.test/a.json",
	};
	const back = pluginClipAsLottie(lottieAsPluginClip(lottie as never));
	// Fields the clip did not have come back undefined, which JSON drops.
	assert.deepEqual(JSON.parse(JSON.stringify(back)), lottie);
});

test("the countdown shows the right number at every moment", () => {
	const d = (over: Partial<CountdownData> = {}): CountdownData => ({ ...countdownClipKind.defaults(), ...over });
	assert.equal(countdownText(d(), 0), "10", "a count down starts on its full value");
	assert.equal(countdownText(d(), 0.01), "10", "and holds it for the first second");
	assert.equal(countdownText(d(), 1), "9");
	assert.equal(countdownText(d(), 9.5), "1");
	assert.equal(countdownText(d(), 10), "0");
	assert.equal(countdownText(d({ endText: "Go!" }), 10), "Go!", "the end text replaces zero");
	assert.equal(countdownText(d({ endText: "Go!" }), 12), "Go!", "and stays after the end");
	assert.equal(countdownText(d({ direction: "up" }), 0), "0");
	assert.equal(countdownText(d({ direction: "up" }), 3.99), "3");
	assert.equal(countdownText(d({ direction: "up" }), 99), "10", "a count up stops at its value");
	assert.equal(countdownText(d({ seconds: 90 }), 0), "01:30", "automatic picks minutes past a minute");
	assert.equal(countdownText(d({ seconds: 3700 }), 0), "01:01:40");
	assert.equal(countdownText(d({ seconds: 5, format: "mm:ss" }), 0), "00:05");
	assert.equal(countdownText(d({ seconds: 5, format: "hh:mm:ss" }), 0), "00:00:05");

	// Its defaults pass its own checks, and the inspector's choices are all labelled.
	assert.deepEqual(normalizeClipData(countdownClipKind, countdownClipKind.defaults()), countdownClipKind.defaults());
	assert.equal(clipDataProblem(countdownClipKind, countdownClipKind.defaults()), null);
	const en = JSON.parse(src("lib/i18n/messages/en/inspector.json")).clipKinds.countdown;
	for (const field of countdownClipKind.fields) {
		assert.ok(en.fields[field.key], `the ${field.key} field has a translation`);
		if (field.type === "choice")
			for (const o of field.options)
				assert.ok(en.options[field.key][o.value.replace(/[^a-z0-9]/gi, "_")], `${field.key}=${o.value} has a translation`);
	}
});

test("a colour setting keeps its see-through when the picker changes it", async () => {
	const { splitColor, joinColor } = await import("../packages/actioneditor-editor/plugins/clip-color");
	assert.deepEqual(splitColor("#00000099"), { hex: "#000000", alpha: 0x99 / 255 });
	assert.deepEqual(splitColor("#fff"), { hex: "#ffffff", alpha: 1 });
	assert.deepEqual(splitColor("#f008"), { hex: "#ff0000", alpha: 0x88 / 255 });
	assert.deepEqual(splitColor("red"), { hex: "#000000", alpha: 1 });
	// A new hue from the picker keeps the old opacity; opaque drops the alpha byte.
	assert.equal(joinColor("#336699", splitColor("#00000099").alpha), "#33669999");
	assert.equal(joinColor("#336699", 1), "#336699");
	assert.equal(joinColor("#336699", 0), "#33669900");
	const section = src("packages/actioneditor-editor/editor/inspector/PluginClipSection.tsx");
	assert.match(section, /onChange\(joinColor\(event\.target\.value, alpha\)\)/, "the picker keeps the alpha");
	assert.match(section, /type="range"[\s\S]{0,300}aria-label=\{opacityName\}/, "the opacity slider is named");
	for (const loc of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const pc = JSON.parse(src(`lib/i18n/messages/${loc}/inspector.json`)).pluginClip;
		assert.ok(pc.opacity && pc.opacityOf?.includes("{label}"), `${loc} names the opacity slider`);
	}
});

test("an agent can list kinds, add a clip and change its settings (editor_plugin_clip)", async () => {
	const { editorTools } = await import("../lib/mcp/tools/editor");
	const tool = editorTools.find((t) => t.name === "editor_plugin_clip");
	assert.ok(tool, "editor_plugin_clip is declared");
	assert.equal(tool.runtime, "browser");
	const props = (tool.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
	assert.deepEqual(props.op.enum, ["kinds", "add", "update"]);
	for (const arg of ["kind", "clipId", "data", "start", "duration", "x", "y", "scale", "opacity"]) assert.ok(props[arg], `takes ${arg}`);
	assert.ok(src("packages/actioneditor-editor/services/mcp-relay-handlers.ts").includes("editor_plugin_clip: editorPluginClip"), "the tab handles it");
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /export async function editorPluginClip/);
	assert.match(ops, /await ensureTrack\("graphics", start, duration\)/, "a new clip goes on a free row, as from the panel");
	assert.match(ops, /ignored = Object\.keys\(given\)\.filter/, "unknown settings are reported, not stored");
	assert.ok(src("docs/mcp/tool-reference.md").includes("editor_plugin_clip"), "the tool reference is regenerated");
});

test("the usual clip tools find a countdown and a Lottie: settings, movement, timing, copy and delete", async () => {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
	const ops = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
	// As the open editor has done.
	(await import("../packages/actioneditor-editor/plugins/builtin")).registerBuiltinClipKinds();
	const engine = new GraphicsEngine();
	const s = () => useProjectStore.getState();
	const before = { project: s().project, engine: useEngineStore.getState().getGraphicsEngine };
	useEngineStore.setState({ getGraphicsEngine: () => engine } as never);
	const { project } = s();
	const row = { id: "g1", type: "graphics", name: "G", clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: [row] } } as never });
	const run = async (tool: (args: Record<string, unknown>) => Promise<unknown>, args: Record<string, unknown>) => (await tool(args)) as Record<string, unknown>;
	try {
		engine.addPluginClip(clip<CountdownData>({ id: "count", trackId: "g1", kind: COUNTDOWN_CLIP_KIND, data: countdownClipKind.defaults() }) as PluginClip);
		engine.addLottieClip({ id: "lottie", type: "lottie", trackId: "g1", startTime: 2, duration: 3, transform, keyframes: [], loop: true, playbackRate: 1, animationJson: { fr: 30, ip: 0, op: 90, layers: [] } } as never);

		for (const [id, get] of [["count", () => engine.getPluginClip("count")], ["lottie", () => engine.getLottieClip("lottie")]] as const) {
			const set = await run(ops.editorSetProps, { clipId: id, x: 0.2, y: 0.8, scale: 0.4, opacity: 0.5, emphasis: "pulse" });
			assert.deepEqual(set.applied, ["transform", "emphasis"]);
			assert.deepEqual([get()?.transform.position, get()?.transform.scale, get()?.transform.opacity], [{ x: 0.2, y: 0.8 }, { x: 0.4, y: 0.4 }, 0.5]);
			assert.equal(get()?.emphasisAnimation?.type, "pulse");

			await run(ops.editorSetMotionPath, { clipId: id, points: [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }] });
			assert.deepEqual(get()?.keyframes?.filter((k) => k.property === "position.x").map((k) => k.value), [0.1, 0.9], "canvas fractions, as this clip stores them");
			await run(ops.editorSetKeyframes, { clipId: id, keyframes: [{ time: 0, property: "opacity", value: 0 }] });
			assert.equal(get()?.keyframes?.length, 5, "the path stays beside a new property");
			await assert.rejects(run(ops.editorSetTransition, { clipId: id, entry: "fade" }), /editor_set_motion/);
			await assert.rejects(run(ops.editorSetCrop, { clipId: id, x: 0.1 }), /not drawn on it/);

			await run(ops.editorEditClip, { op: "move", clipId: id, time: 4 });
			await run(ops.editorEditClip, { op: "trim", clipId: id, outPoint: 6 });
			assert.deepEqual([get()?.startTime, get()?.duration], [4, 2]);
			const copy = await run(ops.editorEditClip, { op: "duplicate", clipId: id });
			const made = engine.getPluginClip(copy.newClipId as string) ?? engine.getLottieClip(copy.newClipId as string);
			assert.deepEqual([made?.startTime, made?.duration, made?.keyframes?.length], [6, 2, 5], "right after, with its movement");
			assert.equal((await run(ops.editorGetClip, { clipId: id })).kind, id === "count" ? "plugin" : "lottie");
			await run(ops.editorEditClip, { op: "delete", clipId: id });
			assert.equal(get(), undefined);
		}

		// The export draws a countdown with its blend and a Lottie without: only one of them takes it.
		const [plugin] = engine.getAllPluginClips();
		const [lottie] = engine.getAllLottieClips();
		assert.deepEqual((await run(ops.editorSetProps, { clipId: plugin.id, blendMode: "screen", rotateX: 20 })), { ok: true, clipId: plugin.id, applied: ["blendMode"], ignored: ["rotate3d"] });
		assert.equal(engine.getPluginClip(plugin.id)?.blendMode, "screen");
		await assert.rejects(run(ops.editorSetProps, { clipId: lottie.id, blendMode: "screen" }), /blendMode: not drawn on a lottie clip/);
	} finally {
		useEngineStore.setState({ getGraphicsEngine: before.engine } as never);
		useProjectStore.setState({ project: before.project });
	}
});

test("search finds clip settings and Lottie playback; Lottie and stickers move from every control", () => {
	const registry = src("packages/actioneditor-editor/editor/search-registry.ts");
	assert.match(registry, /id: "clip-settings"[^}]*sectionId: "clip-settings", visibleFor: \["plugin"\]/);
	assert.match(registry, /id: "lottie-playback"[^}]*sectionId: "lottie-playback", visibleFor: \["lottie"\]/);
	assert.match(src("packages/actioneditor-editor/editor/SearchModal.tsx"), /getPluginClip\?\.\(clipItem\.id\)\) return "plugin"[\s\S]{0,80}getLottieClip\?\.\(clipItem\.id\)\) return "lottie";\s*if \(clipItem\.type === "text-clip"\)/, "before the shape-clip check, which the timeline uses for them");
	assert.match(src("packages/actioneditor-editor/editor/InspectorPanel.tsx"), /sections\.lottiePlayback"\)\} sectionId="lottie-playback"/);
	for (const loc of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const fs = JSON.parse(src(`lib/i18n/messages/${loc}/featureSearch.json`));
		assert.ok(fs.items["clip-settings"]?.name && fs.items["lottie-playback"]?.name, `${loc} names both entries`);
	}

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.match(store, /getStickerClip\(clipId\) \?\? graphicsEngine\.getLottieClip\(clipId\)/, "inspector transform reaches stickers and Lottie");
	assert.match(store, /const lottieClip = graphicsEngine\.getLottieClip\(clipId\);\s*if \(lottieClip\) \{\s*const updatedClip = graphicsEngine\.updateLottieClip\(clipId, \{\s*transform/, "canvas drag reaches Lottie");
	assert.match(store, /getLottieClip\(clipId\)\s*\? graphicsEngine\.updateLottieClip\(clipId, \{ keyframes \}\)/, "keyframes reach Lottie");
	assert.match(store, /getLottieClip\(clipId\)\s*\? graphicsEngine\.updateLottieClip\(clipId, timing\)/, "timing reaches Lottie");
	assert.match(src("packages/actioneditor-editor/editor/Timeline.tsx"), /graphicClip\.type === "lottie"\) \{\s*graphicsEngine\.updateLottieClip\(clipId, \{ startTime: newStartTime \}\)/, "timeline drag moves Lottie");
	assert.match(src("packages/actioneditor-editor/services/trim-history.ts"), /getLottieClip\(clipId\)\) \{\s*return !!graphics\.updateLottieClip\(clipId, timing\)/, "trim handles reach Lottie");
	assert.match(src("packages/actioneditor-core/src/video/video-engine.ts"), /const placed = \{ \.\.\.clip, transform: this\.graphicTransformAt\(clip, time\) \}/, "export places Lottie with its keyframes");
});

test("emphasis works on clip-kind and Lottie clips, the same in preview and export", () => {
	const engine = src("packages/actioneditor-core/src/video/video-engine.ts");
	assert.match(engine, /private graphicTransformAt\(clip: LottieClip \| PluginClip, time: number\): Transform/);
	assert.match(engine, /const rect = viewportRect\(this\.graphicTransformAt\(clip, time\), width, height\);/, "export places a clip-kind clip with its emphasis");
	const preview = src("packages/actioneditor-editor/editor/preview/canvas-renderers.ts");
	assert.doesNotMatch(preview, /clip\.type !== "plugin" &&\s*clip\.emphasisAnimation/, "the preview no longer skips emphasis for a clip kind");
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.match(store, /getPluginClip\(clipId\)\) \{\s*graphicsEngine\.updatePluginClip\(clipId, \{ emphasisAnimation \}\)/, "the store keeps emphasis on a clip-kind clip");
	assert.match(store, /getLottieClip\(clipId\)\) \{\s*graphicsEngine\.updateLottieClip\(clipId, \{ emphasisAnimation \}\)/, "and on a Lottie");
	const inspector = src("packages/actioneditor-editor/editor/InspectorPanel.tsx");
	assert.match(inspector, /clipType === "lottie" \|\|\s*clipType === "plugin"\) && \(\s*<Section\s*title=\{t\("sections\.emphasisAnimation"\)\}/, "the inspector offers the section");
	assert.match(src("packages/actioneditor-editor/editor/search-registry.ts"), /sectionId: "emphasis-animation", visibleFor: \[[^\]]*"lottie", "plugin"\]/, "search finds it");
});
