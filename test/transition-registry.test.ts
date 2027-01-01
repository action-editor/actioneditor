/**
 * Cross-clip transitions used to be seven `case` labels in
 * `TransitionEngine.renderTransition`. They are now descriptors in a registry
 * (`packages/actioneditor-core/src/video/transition-registry.ts`) that the
 * engine looks up, so that a transition can be added without editing the
 * engine.
 *
 * Two things have to hold. The built-ins draw exactly what they drew: every
 * call the engine makes on its 2D context is compared with a recording taken
 * from the switch (see `transition-registry.cases.ts` for why calls and not
 * pixels). And a type the registry has not heard of, which is what a saved
 * project holds when its plugin is off, still draws the crossfade it always
 * drew and never throws.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeEditForRender } from "../integrations/shotstack/normalize";
import { CLIP_STATE_META_KEY, clipStateFor, readClipState, transitionsFromClipStates } from "../lib/clip/state-sideband";
import { editorTools } from "../lib/mcp/tools/editor";
import { validateToolArgs } from "../lib/mcp/validate-args";
import { assertTemplateRendersAnywhere } from "../lib/template/requires";
import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import type { Project } from "../packages/actioneditor-core/src/types/project";
import type { TransitionId } from "../packages/actioneditor-core/src/types/transitions";
import { createTransitionEngine } from "../packages/actioneditor-core/src/video/transition-engine";
import {
	defaultTransitionParams,
	getTransition,
	isBuiltInTransition,
	isPluginTransitionId,
	isRegisteredTransition,
	listTransitions,
	missingTransitions,
	onTransitionsChanged,
	registerTransition,
	type TransitionDescriptor,
	type TransitionRenderContext,
	unregisterTransition,
} from "../packages/actioneditor-core/src/video/transition-registry";
import { type DrawLog, drawAllCases, FROM, installFakeCanvas, TO } from "./transition-registry.cases";
import { readSource } from "./helpers/read-source";

const BUILT_INS = ["crossfade", "dipToBlack", "dipToWhite", "wipe", "slide", "zoom", "push"];

const plugin = (id: string, more: Partial<TransitionDescriptor> = {}): TransitionDescriptor => ({
	id,
	label: "Glitch",
	category: "creative",
	defaultDuration: 0.5,
	render() {},
	...more,
});

async function drawOne(type: string, params: Record<string, unknown>, progress: number): Promise<DrawLog> {
	const { log, restore } = installFakeCanvas();
	try {
		const engine = createTransitionEngine(64, 36);
		const result = await engine.renderTransition(
			FROM as never,
			TO as never,
			{ id: "t", clipAId: "a", clipBId: "b", type, duration: 1, params } as never,
			progress,
		);
		assert.ok(result.frame, "a frame comes back");
		return log.slice();
	} finally {
		restore();
	}
}

test("every built-in is registered, in the order the picker has always shown", () => {
	assert.deepEqual(
		listTransitions().map((t) => t.id),
		BUILT_INS,
	);
	// The names and descriptions the bridge's hard-coded list carried.
	assert.deepEqual(
		listTransitions().map((t) => [t.label, t.description]),
		[
			["Crossfade", "Smooth blend between clips"],
			["Dip to Black", "Fade through black"],
			["Dip to White", "Fade through white"],
			["Wipe", "Wipe from one clip to another"],
			["Slide", "Slide incoming clip over outgoing"],
			["Zoom", "Zoom transition between clips"],
			["Push", "Push outgoing clip with incoming"],
		],
	);
	for (const id of BUILT_INS) assert.ok(isBuiltInTransition(id));
	assert.deepEqual(createTransitionEngine(64, 36).getAvailableTransitionTypes(), BUILT_INS);
});

test("default params are what the engine's switch returned", () => {
	const engine = createTransitionEngine(64, 36);
	const expected: Record<string, unknown> = {
		crossfade: { curve: "ease" },
		dipToBlack: { holdDuration: 0.1 },
		dipToWhite: { holdDuration: 0.1 },
		wipe: { direction: "left", softness: 0 },
		slide: { direction: "left", pushOut: false },
		zoom: { scale: 2, center: { x: 0.5, y: 0.5 } },
		push: { direction: "left" },
	};
	for (const id of BUILT_INS) {
		assert.deepEqual(engine.getDefaultParams(id as never), expected[id], id);
		assert.notEqual(defaultTransitionParams(id), defaultTransitionParams(id), "a new object each time");
	}
	assert.deepEqual(engine.getDefaultParams("acme/unknown"), {});
});

test("the built-ins draw exactly what the switch drew", async () => {
	const expected = JSON.parse(
		readFileSync(join(process.cwd(), "test/fixtures/transition-engine-draw-calls.json"), "utf8"),
	) as Record<string, DrawLog>;
	const { log, restore } = installFakeCanvas();
	try {
		const actual = await drawAllCases(createTransitionEngine as never, log);
		assert.deepEqual(Object.keys(actual), Object.keys(expected), "the same cases, in the same order");
		assert.ok(Object.keys(actual).length > 400, "the recording covers every type, direction and phase");
		for (const [name, calls] of Object.entries(expected)) {
			assert.deepEqual(JSON.parse(JSON.stringify(actual[name])), calls, name);
		}
	} finally {
		restore();
	}
});

test("an id nothing registered draws a crossfade and does not throw", async () => {
	const crossfade = await drawOne("crossfade", {}, 0.3);
	assert.deepEqual(await drawOne("acme/gone", { amount: 9 }, 0.3), crossfade);
	assert.deepEqual(await drawOne("not-a-type", {}, 0.3), crossfade);
	assert.deepEqual(crossfade, [
		["clearRect", 0, 0, 64, 36],
		["=globalAlpha", 0.7],
		["drawImage", "<from>", 0, 0, 64, 36],
		["=globalAlpha", 0.3],
		["drawImage", "<to>", 0, 0, 64, 36],
		["=globalAlpha", 1],
	]);
});

test("ids: a plugin's is owner/name, and a taken one is refused", () => {
	assert.ok(isPluginTransitionId("acme/glitch"));
	for (const bad of ["glitch", "Acme/Glitch", "acme/", "/glitch", "acme/a/b", "acme glitch/x", `a/${"x".repeat(80)}`]) {
		assert.ok(!isPluginTransitionId(bad), bad);
		assert.throws(() => registerTransition(plugin(bad)), /owner\/name/, bad);
	}
	// A bare id is a built-in's, taken or not.
	assert.throws(() => registerTransition(plugin("crossfade")), /already registered/);
	assert.throws(() => registerTransition(plugin("iris")), /owner\/name/);

	const first = plugin("acme/glitch");
	registerTransition(first);
	try {
		registerTransition(first); // the same object again: every bundle path may call this
		assert.equal(listTransitions().length, BUILT_INS.length + 1);
		assert.throws(() => registerTransition(plugin("acme/glitch")), /already registered/);
		assert.equal(getTransition("acme/glitch"), first, "the first one stays");
	} finally {
		unregisterTransition("acme/glitch");
	}

	assert.throws(() => registerTransition(plugin("acme/a", { defaultDuration: 0 })), /default duration/);
	assert.throws(() => registerTransition(plugin("acme/a", { render: undefined as never })), /render/);
	assert.throws(
		() =>
			registerTransition(
				plugin("acme/a", {
					params: [
						{ key: "amount", type: "number", label: "Amount" },
						{ key: "amount", type: "boolean", label: "Again" },
					],
				}),
			),
		/twice/,
	);
	assert.equal(getTransition("acme/a"), undefined, "a refused descriptor is not half-registered");
});

test("register, list, notify, unregister", () => {
	let calls = 0;
	const off = onTransitionsChanged(() => calls++);
	const glitch = plugin("acme/glitch", { defaults: () => ({ amount: 2 }) });
	const spin = plugin("acme/spin");

	registerTransition(glitch);
	registerTransition(spin);
	assert.equal(calls, 2);
	registerTransition(glitch);
	assert.equal(calls, 2, "a repeat registration changes nothing, so it tells no one");
	assert.deepEqual(
		listTransitions().map((t) => t.id),
		[...BUILT_INS, "acme/glitch", "acme/spin"],
		"registered ones follow the built-ins, in the order they arrived",
	);
	assert.deepEqual(defaultTransitionParams("acme/glitch"), { amount: 2 });
	assert.deepEqual(defaultTransitionParams("acme/spin"), {});
	assert.deepEqual(missingTransitions(["wipe", "acme/glitch", "acme/gone", "acme/gone", "dissolve"]), [
		"acme/gone",
		"dissolve",
	]);

	assert.equal(unregisterTransition("acme/glitch"), true);
	assert.equal(unregisterTransition("acme/glitch"), false);
	assert.equal(calls, 3);
	assert.deepEqual(missingTransitions(["acme/glitch", "acme/spin"]), ["acme/glitch"]);

	assert.equal(unregisterTransition("crossfade"), false, "a built-in cannot be removed");
	assert.ok(getTransition("crossfade"));
	assert.equal(calls, 3);

	off();
	unregisterTransition("acme/spin");
	assert.equal(calls, 3, "unsubscribed");
	assert.deepEqual(
		listTransitions().map((t) => t.id),
		BUILT_INS,
	);
});

test("a registered transition is what the engine draws, with eased progress and the stored params", async () => {
	const seen: TransitionRenderContext[] = [];
	registerTransition(
		plugin("acme/glitch", {
			async render(rc) {
				seen.push(rc);
				await Promise.resolve();
				rc.ctx.globalAlpha = 0.25;
				rc.ctx.drawImage(rc.to, 1, 2, rc.width, rc.height);
			},
		}),
	);
	try {
		const log = await drawOne("acme/glitch", { amount: 3, curve: "ease-in" }, 0.5);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].progress, 0.25, "ease-in of 0.5");
		assert.equal(seen[0].width, 64);
		assert.equal(seen[0].height, 36);
		assert.deepEqual(seen[0].params, { amount: 3, curve: "ease-in" });
		assert.deepEqual(log, [
			["clearRect", 0, 0, 64, 36],
			["save"],
			["=globalAlpha", 0.25],
			["drawImage", "<to>", 1, 2, 64, 36],
			["restore"],
		]);

		await drawOne("acme/glitch", {}, 7);
		assert.equal(seen[1].progress, 1, "clamped");
	} finally {
		unregisterTransition("acme/glitch");
	}
});

test("a registered transition that throws costs one crossfade frame, not the render", async () => {
	const warn = console.warn;
	const warnings: unknown[][] = [];
	console.warn = (...args: unknown[]) => void warnings.push(args);
	registerTransition(
		plugin("acme/broken", {
			render(rc) {
				rc.ctx.drawImage(rc.from, 5, 5, 1, 1);
				throw new Error("boom");
			},
		}),
	);
	try {
		const log = await drawOne("acme/broken", {}, 0.3);
		assert.deepEqual(log, [
			["clearRect", 0, 0, 64, 36],
			["save"],
			["drawImage", "<from>", 5, 5, 1, 1],
			["restore"],
			["clearRect", 0, 0, 64, 36],
			["=globalAlpha", 0.7],
			["drawImage", "<from>", 0, 0, 64, 36],
			["=globalAlpha", 0.3],
			["drawImage", "<to>", 0, 0, 64, 36],
			["=globalAlpha", 1],
		]);
		assert.equal(warnings.length, 1);
		assert.match(String(warnings[0][0]), /acme\/broken/);
	} finally {
		console.warn = warn;
		unregisterTransition("acme/broken");
	}
});

test("the engine stores a registered id on the transition it creates", () => {
	const engine = createTransitionEngine(64, 36);
	const clip = (id: string, startTime: number) =>
		({ id, trackId: "t1", startTime, duration: 4, inPoint: 0, outPoint: 4 }) as never;
	registerTransition(plugin("acme/glitch", { defaults: () => ({ amount: 2, seed: 1 }) }));
	try {
		const made = engine.createTransition(clip("a", 0), clip("b", 4), "acme/glitch", 1, { amount: 5 });
		assert.equal(made?.type, "acme/glitch");
		assert.deepEqual(made?.params, { amount: 5, seed: 1 }, "the descriptor's defaults under the caller's");
	} finally {
		unregisterTransition("acme/glitch");
	}
});

test("a registered id survives the save side-band and comes back as it was", () => {
	// A track's transitions are saved on the incoming clip's `openreelClip`
	// marker (lib/clip/state-sideband.ts), where `type` is any string. Nothing
	// on that path maps it to a ShotStack name, so nothing rewrites it.
	const transition = {
		id: "x",
		clipAId: "a",
		clipBId: "b",
		type: "acme/glitch",
		duration: 0.75,
		params: { amount: 3 },
	};
	const state = clipStateFor({ id: "b" }, [transition]);
	assert.deepEqual(state?.transitionFrom, { clipId: "a", type: "acme/glitch", duration: 0.75, params: { amount: 3 } });

	const saved = JSON.parse(JSON.stringify({ openreelClip: state }));
	const read = readClipState(saved);
	const back = transitionsFromClipStates([{ id: "a" }, { id: "b" }], new Map([["b", read!]]), () => "new-id");
	assert.deepEqual(back, [{ ...transition, id: "new-id" }]);
});

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the picker lists the registry", () => {
	const inspector = read("packages/actioneditor-editor/editor/inspector/TransitionInspector.tsx");
	assert.match(inspector, /listTransitions\(\)/);
	assert.match(inspector, /onTransitionsChanged\(/, "and hears about a plugin that loads after it mounts");
	assert.match(inspector, /descriptors\.map\(transitionTypeInfo\)/, "one mapping, the bridge's, for the card");
});

test("the bridge's list of types is the registry's, read when asked", async () => {
	// It was the seven built-ins typed out a second time, which nothing called.
	const { getTransitionBridge, transitionTypeInfo } = await import(
		"../packages/actioneditor-editor/bridges/transition-bridge"
	);
	const bridge = getTransitionBridge();
	assert.deepEqual(
		bridge.getAvailableTransitionTypes().map((t) => [t.type, t.name, t.description, t.hasDirection, t.hasCustomParams]),
		[
			["crossfade", "Crossfade", "Smooth blend between clips", false, false],
			["dipToBlack", "Dip to Black", "Fade through black", false, true],
			["dipToWhite", "Dip to White", "Fade through white", false, true],
			["wipe", "Wipe", "Wipe from one clip to another", true, true],
			["slide", "Slide", "Slide incoming clip over outgoing", true, true],
			["zoom", "Zoom", "Zoom transition between clips", false, true],
			["push", "Push", "Push outgoing clip with incoming", true, false],
		],
		"what the typed-out list said, flag for flag",
	);
	// The bridge reads the registry this test registers with: one copy of it.
	const glitch = plugin("acme/glitch", {
		description: "Tears the frame",
		params: [{ key: "direction", label: "Direction", type: "choice", options: [{ value: "left", label: "Left" }] }],
	});
	registerTransition(glitch);
	try {
		assert.deepEqual(bridge.getAvailableTransitionTypes().at(-1), {
			type: "acme/glitch",
			name: "Glitch",
			description: "Tears the frame",
			hasDirection: true,
			hasCustomParams: true,
		});
		assert.deepEqual(transitionTypeInfo(getTransition("acme/glitch")!), bridge.getAvailableTransitionTypes().at(-1));
		assert.deepEqual(bridge.getDefaultParams("acme/glitch"), {});
	} finally {
		unregisterTransition("acme/glitch");
	}
	assert.equal(bridge.getAvailableTransitionTypes().length, BUILT_INS.length, "gone from the next answer");
});

// ── a registered id as a stored type ─────────────────────────────────────────

/** Two adjacent clips on one track. */
function twoClipProject(): Project {
	const clip = (id: string, startTime: number) => ({
		id,
		startTime,
		inPoint: 0,
		outPoint: 10,
		duration: 10,
		trackId: "track-1",
		mediaId: "media-1",
		type: "video",
		transform: {},
		effects: [],
	});
	return {
		id: "project-1",
		name: "Test",
		createdAt: 0,
		modifiedAt: 0,
		settings: {
			resolution: { width: 1920, height: 1080 },
			frameRate: 30,
			aspectRatio: "16:9",
			backgroundColor: "#000000",
			audioSampleRate: 48000,
		},
		timeline: {
			duration: 20,
			tracks: [{ id: "track-1", name: "V1", type: "video", clips: [clip("a", 0), clip("b", 10)], transitions: [] }],
			subtitles: [],
			markers: [],
		},
		mediaLibrary: { items: [{ id: "media-1", name: "a.mp4", type: "video" }], folders: [] },
	} as unknown as Project;
}

test("a registered id is a transition type to the actions, with no cast", async () => {
	// `TransitionId` is the built-ins' union or `owner/name`. These three lines
	// are the test: they do not compile if the action's type narrows again.
	const registered: TransitionId = "acme/glitch";
	const add: Action = {
		type: "transition/add",
		id: "add-1",
		timestamp: 0,
		params: { clipAId: "a", clipBId: "b", transitionType: registered, duration: 1, transitionParams: { amount: 3 } },
	};
	const project = twoClipProject();
	const executor = new ActionExecutor(new ActionHistory());
	const added = await executor.execute(add, project);
	assert.ok(added.success, added.error?.message);
	const [stored] = project.timeline.tracks[0].transitions;
	assert.equal(stored.type, "acme/glitch", "stored as the id it is");
	assert.deepEqual(stored.params, { amount: 3 });

	// Changed to a built-in and undone: the registered id comes back.
	const update: Action = {
		type: "transition/update",
		id: "update-1",
		timestamp: 1,
		params: { transitionId: stored.id, transitionType: "wipe", params: { direction: "up" } },
	};
	assert.ok((await executor.execute(update, project)).success);
	assert.equal(project.timeline.tracks[0].transitions[0].type, "wipe");
	assert.ok((await executor.undo(project)).success);
	assert.equal(project.timeline.tracks[0].transitions[0].type, "acme/glitch");

	// And to another registered id.
	const toOther: Action = {
		type: "transition/update",
		id: "update-2",
		timestamp: 2,
		params: { transitionId: stored.id, transitionType: "acme/spin" },
	};
	assert.ok((await executor.execute(toOther, project)).success);
	assert.equal(project.timeline.tracks[0].transitions[0].type, "acme/spin");
});

test("the engine makes a transition of a registered type, with its defaults", () => {
	registerTransition(plugin("acme/glitch", { defaults: () => ({ amount: 2 }) }));
	try {
		const engine = createTransitionEngine(64, 36);
		const [a, b] = twoClipProject().timeline.tracks[0].clips;
		const made = engine.createTransition(a, b, "acme/glitch", 1, { seed: 7 });
		assert.equal(made?.type, "acme/glitch");
		assert.deepEqual(made?.params, { amount: 2, seed: 7 });
		assert.deepEqual(engine.getAvailableTransitionTypes(), [...BUILT_INS, "acme/glitch"]);
	} finally {
		unregisterTransition("acme/glitch");
	}
});

test("no cast narrows a registered id back to the built-ins", () => {
	for (const file of [
		"packages/actioneditor-core/src/video/transition-engine.ts",
		"packages/actioneditor-core/src/video/transition-registry.ts",
		"packages/actioneditor-core/src/actions/action-executor.ts",
		"packages/actioneditor-editor/bridges/transition-bridge.ts",
		"packages/actioneditor-editor/editor/inspector/TransitionInspector.tsx",
		"packages/actioneditor-editor/services/mcp-editor-ops.ts",
	]) {
		assert.doesNotMatch(readSource(file), /as (TransitionType|TransitionId)\b/, file);
	}
	const actions = read("packages/actioneditor-core/src/types/actions.ts");
	assert.match(actions, /transitionType: TransitionId;/);
	assert.match(actions, /transitionType\?: TransitionId;/);
	const bridge = read("packages/actioneditor-editor/bridges/transition-bridge.ts");
	assert.doesNotMatch(bridge, /\bTransitionType\b(?!s|Info)/, "the bridge takes a registered id everywhere it takes a type");
});

test("the catalogue nothing drew is gone", () => {
	// `ClipTransitionType`, `TRANSITION_PRESETS` and the rest of the old
	// types/transitions.ts named transitions (iris, blur, dissolve) no engine drew.
	const types = read("packages/actioneditor-core/src/types/transitions.ts");
	const index = read("packages/actioneditor-core/src/types/index.ts");
	for (const name of ["ClipTransitionType", "TRANSITION_PRESETS", "getTransitionPresetById", "ClipTransitionUnion"]) {
		assert.ok(!types.includes(name), name);
		assert.ok(!index.includes(name), name);
	}
});

// ── the AI editing tools ─────────────────────────────────────────────────────

const setTransition = editorTools.find((t) => t.name === "editor_set_transition")!;
const typeSchema = (setTransition.inputSchema.properties as Record<string, Record<string, unknown>>).type;
const [builtInBranch, pluginBranch] = typeSchema.anyOf as [{ enum: string[] }, { pattern: string; maxLength: number }];

test("editor_set_transition's schema lists the built-ins as it did and lets an owner/name id through", () => {
	// The list of built-ins as the schema has always sent it, then "none", which takes a cut's transition off, and "same", which keeps it.
	assert.equal(
		JSON.stringify(builtInBranch.enum),
		'["crossfade","dipToBlack","dipToWhite","wipe","slide","zoom","push","none","same"]',
	);
	assert.deepEqual(builtInBranch.enum, [...BUILT_INS, "none", "same"], "and the registry's built-ins, in its order");
	assert.equal(typeSchema.default, "crossfade");

	const call = (type: unknown) => validateToolArgs(setTransition, { clipId: "a", nextClipId: "b", type });
	for (const id of [...BUILT_INS, "none", "same", "acme/glitch", "a1/b-2"]) {
		const result = call(id);
		assert.ok(result.ok, `${id}: ${JSON.stringify(result)}`);
		assert.equal(result.args.type, id, "sent on as it was given");
	}
	assert.ok(validateToolArgs(setTransition, { clipId: "a", nextClipId: "b" }).ok, "type is still optional");

	// What the server cannot check (is it loaded?) it leaves to the page; what
	// it can (is it an id at all?) it refuses with the list.
	for (const bad of ["iris", "Acme/Glitch", "acme/", "/glitch", "acme/glitch/extra", "acme glitch", `acme/${"x".repeat(80)}`]) {
		const result = call(bad);
		assert.ok(!result.ok, bad);
		assert.match(result.problems.join("\n"), /type must be one of crossfade \| dipToBlack/, bad);
	}
});

test("the schema's rule for a plugin id is the registry's", () => {
	const pattern = new RegExp(pluginBranch.pattern);
	const fits = (id: string) => pattern.test(id) && id.length <= pluginBranch.maxLength;
	for (const id of [
		"acme/glitch",
		"a/b",
		"a1/b-2",
		"acme/",
		"/glitch",
		"Acme/glitch",
		"acme/glitch/extra",
		"-acme/glitch",
		"acme/-glitch",
		"acme_co/glitch",
		"crossfade",
		"",
		`acme/${"x".repeat(75)}`,
		`acme/${"x".repeat(76)}`,
	]) {
		assert.equal(fits(id), isPluginTransitionId(id), JSON.stringify(id));
	}
	assert.match(read("packages/actioneditor-core/src/video/transition-registry.ts"), /const PLUGIN_ID = (.+);/);
	assert.ok(
		read("packages/actioneditor-core/src/video/transition-registry.ts").includes(`/${pluginBranch.pattern.replace(/\//g, "\\/")}/`),
		"the same expression, so they cannot drift without this failing",
	);
});

test("the page decides whether a registered id is one it has", () => {
	// The op itself runs in the page (it imports the editor's stores), so what
	// it asks is tested here and that it asks is read from its source.
	assert.ok(isRegisteredTransition("crossfade"));
	assert.ok(!isRegisteredTransition("acme/glitch"), "well formed, but nothing here registered it");
	assert.ok(!isRegisteredTransition(undefined));
	assert.ok(!isRegisteredTransition(7));
	registerTransition(plugin("acme/glitch"));
	try {
		assert.ok(isRegisteredTransition("acme/glitch"));
	} finally {
		unregisterTransition("acme/glitch");
	}
	assert.ok(!isRegisteredTransition("acme/glitch"), "and not after its plugin is switched off");

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const require_ = ops.slice(ops.indexOf("function requireCrossClipTransition("));
	assert.match(require_.slice(0, 700), /if \(isRegisteredTransition\(id\)\) return id;/);
	assert.match(require_.slice(0, 700), /is not registered in this editor/);
	const op = ops.slice(ops.indexOf("export async function editorSetTransition("));
	assert.match(op.slice(0, 2500), /requireCrossClipTransition\(\s*args\.type \?\? args\.entry \?\? "crossfade",?\s*\)/);
	assert.ok(!ops.includes("CROSS_CLIP_TRANSITIONS"), "no second list of the built-ins to fall out of step");
});

// ── a render that is not this page ───────────────────────────────────────────

test("ShotStack is sent a cut where a cross-clip transition is, built in or registered, and no error", () => {
	// A cross-clip transition has no ShotStack field: it is saved on the
	// incoming clip's `openreelClip` marker, and the request body loses every
	// `openreel*` key. So ShotStack draws neither a built-in nor a plugin's
	// transition; it plays the two clips back to back.
	for (const type of ["crossfade", "wipe", "acme/glitch"]) {
		const marker = clipStateFor({ id: "b" }, [{ clipAId: "a", clipBId: "b", type, duration: 1, params: {} }]);
		const edit = {
			timeline: {
				tracks: [
					{
						clips: [
							{ id: "a", asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 },
							{
								id: "b",
								asset: { type: "video", src: "https://example.com/b.mp4" },
								start: 5,
								length: 5,
								[CLIP_STATE_META_KEY]: marker,
							},
						],
					},
				],
			},
			output: { format: "mp4", size: { width: 1280, height: 720 } },
		};
		assert.doesNotThrow(() => assertTemplateRendersAnywhere(edit), type);
		const sent = normalizeEditForRender(edit);
		assert.deepEqual(
			sent.timeline.tracks[0].clips,
			[
				{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 },
				{ asset: { type: "video", src: "https://example.com/b.mp4" }, start: 5, length: 5 },
			],
			type,
		);
		assert.ok(!JSON.stringify(sent).includes(type === "wipe" ? '"wipe"' : type), `${type} is not in the request`);
		assert.equal((edit.timeline.tracks[0].clips[1] as Record<string, unknown>)[CLIP_STATE_META_KEY], marker, "the saved edit keeps it");
	}
});
