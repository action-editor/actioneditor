/**
 * The editor tools take registered ids, not only built-in names
 * (packages/actioneditor-editor/services/mcp-registered-ids.ts and the
 * schemas in lib/mcp/tools/editor.ts): a text animation, a caption animation,
 * a PiP layout, a particle preset and an SVG animation preset that a plugin or
 * a preset pack registered are accepted by their `owner/name` id, an unknown
 * id is refused with a message that names it, and the built-ins are unchanged.
 * A cross-clip transition also takes `params` for the settings it declares.
 *
 * Run: pnpm exec tsx test/mcp-registered-ids.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CaptionAnimation,
	listCaptionAnimations,
	listTextAnimations,
	listTransitions,
	particlePresetRegistry,
	PIP_PRESET_IDS,
	pipPresetRegistry,
	registerCaptionAnimation,
	registerTextAnimation,
	registerTransition,
	svgAnimationPresetRegistry,
	type TextAnimationDefinition,
	unregisterCaptionAnimation,
	unregisterTextAnimation,
	unregisterTransition,
} from "@actioneditor/core";
import { DEFAULT_UNIT_ANIMATION_STATE } from "../packages/actioneditor-core/src/text/text-animation-presets";
import { editorTools } from "../lib/mcp/tools/editor";
import type { ToolDef } from "../lib/mcp/types";
import { validateToolArgs } from "../lib/mcp/validate-args";
import {
	crossClipTransitionParams,
	findSvgAnimation,
	requireCaptionAnimation,
	requireParticlePreset,
	requirePipPreset,
	requireSvgAnimation,
	requireTextAnimation,
} from "../packages/actioneditor-editor/services/mcp-registered-ids";
import { readSource } from "./helpers/read-source";

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`ok - ${name}`);
}

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const tool = (name: string): ToolDef => {
	const found = editorTools.find((t) => t.name === name);
	assert.ok(found, `${name} is an editor tool`);
	return found;
};
type Branches = { anyOf?: Array<{ enum?: string[]; pattern?: string; maxLength?: number }> };
const prop = (name: string, field: string) => (tool(name).inputSchema.properties as Record<string, Branches>)[field];
const names = (name: string, field: string) => prop(name, field).anyOf?.find((b) => b.enum)?.enum ?? [];

// ── the ops' checks ──────────────────────────────────────────────────────────

test("a text animation: built-ins as before, a registered id accepted, an unknown one refused by name", () => {
	for (const a of listTextAnimations()) assert.equal(requireTextAnimation(a.id, "preset", "editor_animate_text"), a.id);
	assert.equal(requireTextAnimation(" typewriter ", "preset", "editor_animate_text"), "typewriter");

	const swing: TextAnimationDefinition = { id: "acme/swing", label: "Swing", apply: () => DEFAULT_UNIT_ANIMATION_STATE };
	assert.throws(
		() => requireTextAnimation("acme/swing", "preset", "editor_animate_text"),
		/editor_animate_text: the preset "acme\/swing" is not registered in this editor .*Registered: none, typewriter, fade/,
	);
	registerTextAnimation(swing);
	try {
		assert.equal(requireTextAnimation("acme/swing", "animation", "editor_add_text"), "acme/swing");
		assert.throws(() => requireTextAnimation("acme/other", "animation", "editor_add_text"), /"acme\/other" is not registered.*acme\/swing/);
	} finally {
		unregisterTextAnimation("acme/swing");
	}
	assert.throws(() => requireTextAnimation("acme/swing", "animation", "editor_add_text"), /not registered/, "not after its plugin is off");

	// A wrong name is no longer applied as "fade".
	assert.throws(
		() => requireTextAnimation("zoom-in", "entry", "editor_set_transition"),
		/editor_set_transition: entry must be one of none, typewriter, fade, .* \(got "zoom-in"\)/,
	);
	assert.throws(() => requireTextAnimation(undefined, "preset", "editor_animate_text"), /preset must be one of/);
	assert.throws(() => requireTextAnimation("", "preset", "editor_animate_text"), /preset must be one of/);
});

test("a caption animation: the id a subtitle holds, another name read as its animation, an unknown one refused", () => {
	for (const a of listCaptionAnimations()) assert.equal(requireCaptionAnimation(a.id, "animationStyle", "editor_add_captions"), a.id);
	assert.equal(requireCaptionAnimation("highlight", "animationStyle", "editor_add_captions"), "word-highlight");
	assert.equal(requireCaptionAnimation("Karaoke", "animationStyle", "editor_add_captions"), "karaoke");

	const shout: CaptionAnimation = { id: "acme/shout", label: "Shout", render: () => ({ segments: [], visible: true }) };
	assert.throws(() => requireCaptionAnimation("acme/shout", "animationStyle", "editor_add_captions"), /"acme\/shout" is not registered in this editor/);
	registerCaptionAnimation(shout);
	try {
		assert.equal(requireCaptionAnimation("acme/shout", "animationStyle", "editor_add_voiceover"), "acme/shout");
	} finally {
		unregisterCaptionAnimation("acme/shout");
	}
	assert.throws(
		() => requireCaptionAnimation("pop-in", "animationStyle", "editor_add_captions"),
		/editor_add_captions: animationStyle must be one of none, word-highlight, .* \(got "pop-in"\)/,
	);
});

test("a PiP layout: the registry is asked, so a pack's layout works", () => {
	for (const id of PIP_PRESET_IDS) assert.equal(requirePipPreset(id, "pipPreset", "editor_set_props").id, id);
	const layout = { id: "acme/lower-third", name: "Lower third", kind: "corner" as const, position: { x: 0, y: 0.3 }, scale: { x: 0.9, y: 0.3 } };
	assert.throws(
		() => requirePipPreset("acme/lower-third", "pipPreset", "editor_set_props"),
		/editor_set_props: the pipPreset "acme\/lower-third" is not registered in this editor .*Registered: top-left/,
	);
	pipPresetRegistry.register(layout);
	try {
		assert.equal(requirePipPreset("acme/lower-third", "pipPreset", "editor_set_props"), layout);
	} finally {
		pipPresetRegistry.unregister("acme/lower-third");
	}
	assert.throws(() => requirePipPreset("middle", "pipPreset", "editor_set_props"), /pipPreset must be one of top-left, .* \(got "middle"\)/);
});

test("a particle preset: by id or by effect type, and no first preset for a wrong name", () => {
	const builtIns = particlePresetRegistry.builtins;
	for (const p of builtIns) assert.equal(requireParticlePreset(p.id, "type", "editor_add_particle"), p);
	// A type gives its first preset, as before.
	assert.equal(requireParticlePreset("sparkle", "type", "editor_add_particle").id, "sparkle-magic");
	assert.equal(requireParticlePreset("dust", "type", "editor_add_particle").id, "dust-ambient");

	const mine = { ...builtIns[0], id: "acme/embers", name: "Embers" };
	particlePresetRegistry.register(mine);
	try {
		assert.equal(requireParticlePreset("acme/embers", "type", "editor_add_particle"), mine);
		assert.equal(requireParticlePreset(mine.type, "type", "editor_add_particle"), builtIns[0], "a type still gives the built-in first");
	} finally {
		particlePresetRegistry.unregister("acme/embers");
	}
	assert.throws(() => requireParticlePreset("acme/embers", "type", "editor_add_particle"), /"acme\/embers" is not registered in this editor/);
	assert.throws(() => requireParticlePreset("fireworks", "type", "editor_add_particle"), /type must be one of dissolve, .*sparkle-magic.* \(got "fireworks"\)/);
});

test("an SVG animation: a type, or a registered preset with its own duration and easing", () => {
	for (const p of svgAnimationPresetRegistry.builtins) {
		const found = requireSvgAnimation(p.id, "animation", "editor_add_svg");
		assert.equal(found.type, p.id);
	}
	assert.equal(findSvgAnimation("zoom-in")?.type, "scale");
	assert.equal(findSvgAnimation("zoom-out")?.type, "scale");
	assert.equal(findSvgAnimation(""), null);
	assert.equal(findSvgAnimation(undefined), null);

	const slow = {
		id: "acme/slow-draw",
		name: "Slow draw",
		description: "Draws for eight seconds",
		category: "entrance" as const,
		type: "draw" as const,
		defaultDuration: 8,
		defaultEasing: "linear",
	};
	svgAnimationPresetRegistry.register(slow);
	try {
		const found = requireSvgAnimation("acme/slow-draw", "entry", "editor_set_transition");
		assert.equal(found.type, "draw");
		assert.equal(found.defaultDuration, 8);
		assert.equal(svgAnimationPresetRegistry.isBuiltin(found.id), false);
	} finally {
		svgAnimationPresetRegistry.unregister("acme/slow-draw");
	}
	assert.throws(() => requireSvgAnimation("acme/slow-draw", "entry", "editor_set_transition"), /"acme\/slow-draw" is not registered in this editor/);
	assert.throws(() => requireSvgAnimation("spin", "animation", "editor_add_svg"), /editor_add_svg: animation must be one of none, fade, .* \(got "spin"\)/);
});

test("a cross-clip transition's params: the defaults, then the caller's values for declared settings only", () => {
	// A built-in declares no settings and starts from nothing, as before.
	assert.deepEqual(crossClipTransitionParams("wipe", undefined), { params: {}, ignored: [] });
	assert.deepEqual(crossClipTransitionParams("wipe", { softness: 0.4 }), { params: {}, ignored: ["softness"] });

	registerTransition({
		id: "acme/glitch",
		label: "Glitch",
		category: "creative",
		defaultDuration: 0.5,
		params: [
			{ key: "amount", type: "number", label: "Amount", min: 0, max: 10 },
			{ key: "tint", type: "color", label: "Tint" },
		],
		defaults: () => ({ amount: 2, tint: "#ff0000" }),
		render() {},
	});
	try {
		assert.deepEqual(crossClipTransitionParams("acme/glitch", undefined), { params: { amount: 2, tint: "#ff0000" }, ignored: [] });
		assert.deepEqual(crossClipTransitionParams("acme/glitch", { amount: 7, speed: 3, tint: undefined }), {
			params: { amount: 7, tint: "#ff0000" },
			ignored: ["speed"],
		});
		// Not an object: the defaults alone.
		for (const given of ["amount=7", 7, null, [1, 2]])
			assert.deepEqual(crossClipTransitionParams("acme/glitch", given).params, { amount: 2, tint: "#ff0000" });
		assert.notEqual(crossClipTransitionParams("acme/glitch", {}).params, crossClipTransitionParams("acme/glitch", {}).params);
	} finally {
		unregisterTransition("acme/glitch");
	}

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const op = ops.slice(ops.indexOf("export async function editorSetTransition("));
	assert.match(op.slice(0, 3500), /crossClipTransitionParams\(\s*type,\s*args\.params,?\s*\)/);
	assert.match(op.slice(0, 3500), /ignoredParams/);

	const schema = (tool("editor_set_transition").inputSchema.properties as Record<string, { type?: string; description?: string }>).params;
	assert.equal(schema.type, "object");
	assert.match(String(schema.description), /ignoredParams/);
	const checked = validateToolArgs(tool("editor_set_transition"), { clipId: "a", nextClipId: "b", type: "acme/glitch", params: { amount: 7 } });
	assert.equal(checked.ok, true);
	assert.deepEqual((checked as { args: Record<string, unknown> }).args.params, { amount: 7 });
});

// ── the ops call them ────────────────────────────────────────────────────────

test("the ops ask the registries and keep no list of built-in ids", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	for (const gone of ["TEXT_PRESETS", "GRAPHIC_ANIMS", "PIP_PRESET_IDS", "PARTICLE_PRESETS"])
		assert.ok(!ops.includes(gone), `${gone} is gone from the ops`);
	const body = (fn: string, length: number) => {
		const at = ops.indexOf(`export async function ${fn}(`);
		assert.ok(at > 0, `${fn} not found`);
		return ops.slice(at, at + length);
	};
	assert.match(body("editorAddText", 4000), /requireTextAnimation\(args\.animation, "animation", "editor_add_text"\)/);
	assert.match(body("editorAnimateText", 600), /requireTextAnimation\(args\.preset, "preset", "editor_animate_text"\)/);
	assert.match(body("editorSetTransition", 4500), /requireTextAnimation\(/);
	assert.match(body("editorSetTransition", 6000), /requireSvgAnimation\(entry, "entry", "editor_set_transition"\)/);
	assert.match(body("editorAddSvg", 1500), /requireSvgAnimation\(/);
	assert.match(body("editorSetProps", 6000), /requirePipPreset\(args\.pipPreset, "pipPreset", "editor_set_props"\)/);
	assert.match(body("editorAddParticle", 900), /requireParticlePreset\(type, "type", "editor_add_particle"\)/);
	assert.match(body("editorAddCaptions", 600), /requireCaptionAnimation\(/);
	assert.match(body("editorAddVoiceover", 2500), /requireCaptionAnimation\(/);
	// An SVG's animation is checked before the clip is made.
	const svg = body("editorAddSvg", 3000);
	assert.ok(svg.indexOf("requireSvgAnimation(") < svg.indexOf("importSVG("));

	// The two authoring paths that cannot refuse keep a registered animation.
	for (const path of ["packages/actioneditor-editor/editor/insert-template-component.ts", "lib/editor/template-author.ts"]) {
		const src = read(path);
		assert.ok(!src.includes("TEXT_PRESETS"), `${path} keeps no list of presets`);
		assert.ok(src.includes("getTextAnimation("), `${path} asks the registry`);
	}
});

// ── the schemas ──────────────────────────────────────────────────────────────

test("each schema lists exactly the built-ins and takes an owner/name id", () => {
	const text = listTextAnimations().map((a) => a.id);
	assert.deepEqual(names("editor_add_text", "animation"), text);
	assert.deepEqual(names("editor_animate_text", "preset"), text);

	const captions = [...listCaptionAnimations().map((a) => a.id), "highlight"];
	assert.deepEqual(names("editor_add_captions", "animationStyle"), captions);
	assert.deepEqual(names("editor_add_voiceover", "animationStyle"), captions);

	assert.deepEqual(names("editor_set_props", "pipPreset"), [...PIP_PRESET_IDS]);
	assert.deepEqual(
		names("editor_set_transition", "type"),
		// "none" takes the transition off a cut, "same" keeps it and changes how long it takes.
		[...listTransitions().map((t) => t.id), "none", "same"],
	);

	for (const [name, field] of [
		["editor_add_text", "animation"],
		["editor_animate_text", "preset"],
		["editor_add_captions", "animationStyle"],
		["editor_add_voiceover", "animationStyle"],
		["editor_set_props", "pipPreset"],
		["editor_set_transition", "type"],
	] as const) {
		const branch = prop(name, field).anyOf?.find((b) => b.pattern);
		assert.ok(branch?.pattern, `${name}.${field} has a pattern branch`);
		assert.equal(branch.maxLength, 80);
		const shape = new RegExp(branch.pattern);
		assert.ok(shape.test("acme/swing"));
		assert.ok(shape.test("plugin-com-acme-looks/swing"));
		assert.ok(!shape.test("Acme/Swing") && !shape.test("swing") && !shape.test("a/b/c"));
		assert.match(String((prop(name, field) as { description?: string }).description), /owner\/name/, `${name}.${field} says registered ids are accepted`);
	}
	for (const name of ["editor_add_svg", "editor_add_particle"])
		assert.match(JSON.stringify(tool(name)), /owner\/name/, `${name} says registered ids are accepted`);
});

test("validate-args passes a registered id, repairs a near-miss name, refuses the rest", () => {
	const ok = (name: string, args: Record<string, unknown>) => {
		const result = validateToolArgs(tool(name), args);
		assert.equal(result.ok, true, `${name} ${JSON.stringify(args)}: ${JSON.stringify(result)}`);
		return result as { args: Record<string, unknown>; corrections: Array<{ kind: string; from: string; to: string }> };
	};
	// A well-formed id reaches the editor untouched, even one letter from a name.
	assert.equal(ok("editor_animate_text", { clipId: "c", preset: "acme/swing" }).args.preset, "acme/swing");
	assert.deepEqual(ok("editor_animate_text", { clipId: "c", preset: "acme/fade" }).corrections, []);
	assert.equal(ok("editor_add_text", { text: "Hi", animation: "plugin-com-acme/pop" }).args.animation, "plugin-com-acme/pop");
	assert.equal(ok("editor_set_props", { clipId: "c", pipPreset: "acme/lower-third" }).args.pipPreset, "acme/lower-third");
	assert.equal(ok("editor_add_captions", { text: "Hi", animationStyle: "acme/shout" }).args.animationStyle, "acme/shout");
	assert.equal(ok("editor_set_transition", { clipId: "a", nextClipId: "b", type: "acme/glitch" }).args.type, "acme/glitch");

	// Built-ins as they are.
	assert.deepEqual(ok("editor_animate_text", { clipId: "c", preset: "word-by-word" }).corrections, []);
	assert.deepEqual(ok("editor_set_props", { clipId: "c", pipPreset: "bottom-right" }).corrections, []);
	assert.deepEqual(ok("editor_add_captions", { text: "Hi", animationStyle: "highlight" }).corrections, []);

	// A near miss is read as the name.
	const fixed = ok("editor_animate_text", { clipId: "c", preset: "Slide_Up" });
	assert.equal(fixed.args.preset, "slide-up");
	assert.deepEqual(
		fixed.corrections.map((c) => [c.kind, c.from, c.to]),
		[["enum", "Slide_Up", "slide-up"]],
	);
	assert.equal(ok("editor_set_props", { clipId: "c", pipPreset: "BottomRight" }).args.pipPreset, "bottom-right");

	// Neither a name nor an id.
	const bad = validateToolArgs(tool("editor_animate_text"), { clipId: "c", preset: "Not A Preset" });
	assert.equal(bad.ok, false);
	assert.match((bad as { problems: string[] }).problems.join("\n"), /preset must be one of none \| typewriter \| fade/);
	assert.equal(validateToolArgs(tool("editor_set_props"), { clipId: "c", pipPreset: `acme/${"x".repeat(80)}` }).ok, false, "an id over 80 characters");
});

console.log(`\n${passed} passed`);
