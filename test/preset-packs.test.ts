/**
 * Preset packs (lib/presets/pack.ts) and the registries they fill
 * (packages/actioneditor-core/src/presets/preset-registry.ts).
 *
 * A pack is data only: it is checked field by field, numbers are pulled into
 * the range the engine reads, and installing it adds `owner/name` presets
 * AFTER the built-ins, which keep their ids and order.
 */
import assert from "node:assert/strict";
import { createEffectFromPreset, PARTICLE_PRESETS, particlePresetRegistry } from "@actioneditor/core/effects/particle-presets";
import { stickerCatalogRegistry, StickerLibrary } from "@actioneditor/core/graphics/sticker-library";
import { soundCatalogRegistry, dataUrlToBlob } from "@actioneditor/core/audio/sound-library-engine";
import { SVG_ANIMATION_PRESETS, svgAnimationFromPreset, svgAnimationPresetRegistry } from "@actioneditor/core/graphics/svg-animation-presets";
import { lutPresetRegistry } from "@actioneditor/core/presets/lut-presets";
import { createPresetRegistry, isNamespacedPresetId } from "@actioneditor/core/presets/preset-registry";
import {
	buildFilterPresetEffects,
	FILTER_PRESETS,
	filterPresetRegistry,
	getAllPresets,
	getPresetById,
	getPresetsByCategory,
	matchFilterPreset,
} from "@actioneditor/core/video/filter-presets";
import { getPipPreset, matchPipPreset, PIP_PRESET_IDS, PIP_PRESETS, pipPresetRegistry, resolvePipPreset } from "@actioneditor/core/video/pip-presets";
import { ALL_EXPORT_PRESETS, exportPresetRegistry, exportPresetsManager } from "../packages/actioneditor-editor/services/export-presets";
import {
	BUILT_IN_MOTION_PRESETS,
	listAvailablePresets,
	loadMotionPreset,
	motionPresetRegistry,
} from "../packages/actioneditor-editor/services/motion-presets";
import {
	addPresetPack,
	INSTALLED_PRESET_PACKS_KEY,
	loadInstalledPresetPacks,
	removePresetPack,
} from "../lib/presets/installed-packs";
import {
	installPresetPack,
	listInstalledPresetPacks,
	parsePresetPack,
	PRESET_PACK_MAX_BYTES,
	PRESET_PACK_MAX_COUNT,
	type PresetPack,
	uninstallPresetPack,
} from "../lib/presets/pack";

const CUBE = ["LUT_3D_SIZE 2", "0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"].join("\n");
// A 1x1 PNG and a few bytes standing in for audio: the pack checks the
// envelope (type, encoding, size), not the codec.
const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const MP3 = "data:audio/mpeg;base64,SUQzAwAAAAAAAA==";

const base = () => ({ packVersion: 1, id: "acme.looks", name: "Acme Looks", author: "Acme", version: "1.0.0" });

const full = () => ({
	...base(),
	filterLooks: [
		{
			id: "warm-film",
			name: "Warm Film",
			category: "vintage",
			description: "Warm and soft",
			effects: [
				{ type: "contrast", params: { value: 1.1 } },
				{ type: "vignette", params: { amount: 0.3, midpoint: 0.5, roundness: 0.5, feather: 0.7 } },
			],
		},
	],
	motionPresets: [
		{
			id: "drop-in",
			name: "Drop In",
			category: "entrance",
			tracks: [
				{
					property: "position.y",
					relative: true,
					keyframes: [
						{ time: 0, value: -200, easing: "ease-out-back" },
						{ time: 0.8, value: 0 },
					],
				},
			],
		},
	],
	particlePresets: [{ id: "embers", name: "Embers", type: "sparkle", config: { particleCount: 80, colors: ["#ff6600"], gravity: -40 } }],
	svgAnimations: [{ id: "slow-draw", name: "Slow Draw", type: "draw", duration: 2.5, easing: "cubic-bezier(0.2, 0, 0, 1)" }],
	pipPresets: [{ id: "lower-third", name: "Lower Third", kind: "corner", position: { x: 0, y: 0.38 }, scale: { x: 0.25, y: 0.25 } }],
	exportPresets: [
		{
			id: "square-hd",
			name: "Square HD",
			platform: "Acme",
			aspectRatio: "1:1",
			settings: {
				format: "mp4",
				codec: "h264",
				width: 1080,
				height: 1080,
				frameRate: 30,
				bitrate: 8000,
				bitrateMode: "vbr",
				quality: 85,
				keyframeInterval: 60,
				audioSettings: { format: "aac", sampleRate: 48000, bitDepth: 16, bitrate: 192, channels: 2 },
			},
		},
	],
	luts: [{ id: "identity", name: "Identity", format: "cube", text: CUBE }],
	stickers: [{ id: "dot", name: "Dot", imageUrl: PNG, tags: ["tiny"] }],
	sounds: [{ id: "blip", name: "Blip", category: "sfx", subcategory: "ui", duration: 0.2, audioUrl: MP3 }],
});

const ok = (json: unknown): PresetPack => {
	const result = parsePresetPack(json);
	assert.ok(result.ok, result.ok ? "" : result.error);
	return result.pack;
};
const refused = (json: unknown, pattern: RegExp, why: string) => {
	const result = parsePresetPack(json);
	assert.ok(!result.ok, `${why}: should be refused`);
	assert.match(result.error, pattern, why);
};

// ── the registry ───────────────────────────────────────────────────────────

{
	const a = { id: "one" };
	const b = { id: "two" };
	const registry = createPresetRegistry<{ id: string; n?: number }>({
		family: "thing",
		builtins: [a, b],
		validate: (p) => (p.n !== undefined && p.n < 0 ? "n is negative." : null),
	});
	let calls = 0;
	const off = registry.onChanged(() => calls++);

	assert.deepEqual(registry.list(), [a, b], "built-ins list in their own order");
	assert.equal(registry.list(), registry.list(), "list() is the same array until something changes");
	assert.throws(() => registry.register({ id: "three" }), /owner\/name/, "a bare id is a built-in's; a registered one is namespaced");
	assert.throws(() => registry.register({ id: "Acme/Three" }), /owner\/name/);

	const x = { id: "acme/x" };
	registry.register(x);
	registry.register(x);
	assert.equal(calls, 1, "the same object again is a no-op");
	assert.throws(() => registry.register({ id: "acme/x" }), /already registered/, "a taken id is refused, not replaced");
	assert.throws(() => registry.register({ id: "acme/bad", n: -1 }), /n is negative/, "validate can refuse");
	assert.deepEqual(registry.list(), [a, b, x], "registered presets come after the built-ins");
	assert.equal(registry.get("acme/x"), x);
	assert.equal(registry.isBuiltin("one"), true);
	assert.equal(registry.isBuiltin("acme/x"), false);

	assert.equal(registry.unregister("one"), false, "a built-in cannot be removed");
	assert.equal(registry.unregister("acme/x"), true);
	assert.equal(registry.unregister("acme/x"), false);
	assert.deepEqual(registry.list(), [a, b]);
	assert.equal(calls, 2);
	off();
	registry.register(x);
	assert.equal(calls, 2, "an unsubscribed listener is not called");

	assert.equal(isNamespacedPresetId("acme/x"), true);
	assert.equal(isNamespacedPresetId("acme.looks/x"), false, "a pack id is not an owner");
	assert.equal(isNamespacedPresetId("x"), false);
}

// ── parse: accepted ────────────────────────────────────────────────────────

{
	const pack = ok(JSON.stringify(full()));
	assert.equal(pack.id, "acme.looks");
	assert.equal(pack.filterLooks[0].id, "acme/warm-film", "preset ids are namespaced by the pack's owner");
	assert.equal(pack.motionPresets[0].duration, 0.8, "a motion preset's duration defaults to its last keyframe");
	assert.equal(pack.particlePresets[0].config.particleCount, 80);
	assert.equal(pack.particlePresets[0].config.blendMode, "add", "config left out keeps the engine default");
	assert.equal(pack.svgAnimations[0].category, "entrance");
	assert.equal(pack.exportPresets[0].category, "custom");
	assert.equal(pack.stickers[0].category, "custom");
	assert.equal(pack.sounds[0].license, "custom");

	assert.deepEqual(ok(JSON.parse(JSON.stringify(pack))), pack, "a checked pack is still the file format");
	assert.deepEqual(ok(full()), pack, "the parsed value is taken as well as the text");

	const written = full();
	written.filterLooks[0].id = "acme/warm-film";
	assert.equal(ok(written).filterLooks[0].id, "acme/warm-film", "an id may be written in full under the pack's own owner");

	const audioOnly = {
		...base(),
		exportPresets: [
			{ id: "pod", name: "Podcast", platform: "Acme", settings: { format: "mp3", sampleRate: 44100, bitDepth: 16, bitrate: 128, channels: 1 } },
		],
	};
	assert.equal("codec" in ok(audioOnly).exportPresets[0].settings, false, "audio-only export settings are taken");
}

// ── parse: refused ─────────────────────────────────────────────────────────

{
	refused("{nope", /not valid JSON/, "bad JSON");
	refused([], /must be an object/, "an array");
	refused({ ...full(), packVersion: 2 }, /packVersion/, "another version");
	refused({ ...full(), id: "acme" }, /owner\.name/, "an id with no owner");
	refused({ ...full(), id: "Acme.Looks" }, /owner\.name/, "an uppercase id");
	refused({ ...full(), version: "one" }, /1\.0\.0/, "a version that is not a version");
	refused({ ...full(), name: "" }, /pack\.name/, "an empty name");
	refused({ ...full(), scripts: ["alert(1)"] }, /unknown field "scripts"/, "an unknown top-level field");
	refused(base(), /no presets/, "an empty pack");

	const mutate = (fn: (pack: ReturnType<typeof full>) => void) => {
		const pack = full() as any;
		fn(pack);
		return pack;
	};
	refused(
		mutate((p) => { (p.filterLooks[0] as any).onApply = "x"; }),
		/filterLooks\[0\] has an unknown field "onApply"/,
		"an unknown preset field",
	);
	refused(
		mutate((p) => { (p.filterLooks[0].effects[0].params as any).filterPresetId = "cinematic-noir"; }),
		/unknown field "filterPresetId"/,
		"a param the effect does not have",
	);
	refused(mutate((p) => { (p.filterLooks[0].effects[0] as any).type = "chromaKey"; }), /type must be one of/, "an effect that is not a filter");
	refused(
		mutate((p) => { p.filterLooks[0].effects.push({ type: "contrast", params: { value: 1 } } as any); }),
		/twice/,
		"an effect type listed twice",
	);
	refused(mutate((p) => { (p.filterLooks[0].effects[0].params as any).value = "1.1"; }), /must be a number/, "a number as text");
	refused(mutate((p) => { p.filterLooks[0].id = "other/warm-film"; }), /lowercase name/, "an id under someone else's owner");
	refused(mutate((p) => { p.filterLooks.push({ ...p.filterLooks[0] }); }), /used twice/, "an id used twice");
	refused(mutate((p) => { (p.svgAnimations[0] as any).type = "explode"; }), /type must be one of/, "an animation the renderer does not draw");
	refused(mutate((p) => { p.svgAnimations[0].easing = "steps(4); background:url(x)"; }), /easing/, "an easing that is not one");
	refused(mutate((p) => { p.particlePresets[0].config.colors = ["red"]; }), /hex colour/, "a colour that is not hex");
	refused(mutate((p) => { (p.exportPresets[0].settings as any).copyJoin = "source"; }), /unknown field "copyJoin"/, "an export setting a pack may not set");
	refused(mutate((p) => { p.luts[0].text = "LUT_3D_SIZE 2\n0 0 0"; }), /not a usable \.cube LUT/, "a LUT that does not parse");
	refused(mutate((p) => { p.luts[0].text = `# ${"x".repeat(257 * 1024)}\n${CUBE}`; }), /larger than 256 KB/, "a LUT over 256 KB");
	refused(mutate((p) => { p.stickers[0].imageUrl = "https://example.com/dot.png"; }), /inline data: URL/, "a sticker on the network");
	refused(
		mutate((p) => { p.stickers[0].imageUrl = "data:image/svg+xml;base64,PHN2Zy8+"; }),
		/PNG, JPEG, WebP or GIF/,
		"an SVG sticker",
	);
	refused(mutate((p) => { p.stickers[0].imageUrl = "data:text/html;base64,PGI+"; }), /PNG, JPEG/, "a sticker that is not an image");
	refused(mutate((p) => { p.sounds[0].audioUrl = "javascript:alert(1)"; }), /data: URL/, "a sound that is not a data: URL");
	refused(
		mutate((p) => { p.pipPresets = Array.from({ length: PRESET_PACK_MAX_COUNT.pipPresets + 1 }, (_, i) => ({ ...p.pipPresets[0], id: `p${i}` })); }),
		/at most 100/,
		"more layouts than a pack may carry",
	);

	const huge = JSON.stringify({ ...full(), description: "x".repeat(PRESET_PACK_MAX_BYTES) });
	refused(huge, /larger than 2 MB/, "a pack over 2 MB as text");
	refused({ ...full(), description: "x".repeat(PRESET_PACK_MAX_BYTES) }, /larger than 2 MB/, "a pack over 2 MB as a value");
}

// ── parse: numbers are clamped ─────────────────────────────────────────────

{
	const wild = full() as any;
	wild.filterLooks[0].effects = [
		{ type: "brightness", params: { value: 50 } },
		{ type: "contrast", params: { value: -3 } },
		{ type: "blur", params: { radius: 400, type: "gaussian" } },
		{ type: "grain", params: { amount: 9, size: 0, roughness: 2, colored: true } },
	];
	wild.motionPresets[0].tracks = [
		{ property: "opacity", keyframes: [{ time: -1, value: 7 }, { time: 99, value: -7 }] },
		{ property: "scale", keyframes: [{ time: 0, value: 1e9 }] },
	];
	wild.motionPresets[0].duration = 0.1;
	wild.particlePresets[0].config = { particleCount: 1e7, speed: -5, size: { min: 50, max: 2 }, opacity: { start: 4, end: -4 }, emissionRate: 0 };
	wild.svgAnimations[0].duration = 500;
	wild.pipPresets[0].position = { x: -40, y: 40 };
	wild.pipPresets[0].scale = { x: 0, y: 90 };
	Object.assign(wild.exportPresets[0].settings, { width: 100001, height: 721, frameRate: 1000, quality: 0, bitrate: 1 });
	wild.sounds[0].duration = -4;
	wild.sounds[0].bpm = 9000;

	const pack = ok(wild);
	const params = pack.filterLooks[0].effects.map((e) => e.params as Record<string, unknown>);
	assert.equal(params[0].value, 1, "brightness stops at +1");
	assert.equal(params[1].value, 0, "contrast stops at 0");
	assert.equal(params[2].radius, 10, "blur stops where the shader does");
	assert.deepEqual(params[3], { amount: 1, size: 0.5, roughness: 1, colored: true });

	const [opacity, scale] = pack.motionPresets[0].tracks;
	assert.deepEqual(opacity.keyframes, [{ time: 0, value: 1 }, { time: 10, value: 0 }]);
	assert.equal(scale.keyframes[0].value, 10);
	assert.equal(pack.motionPresets[0].duration, 10, "duration is never shorter than the last keyframe");

	const config = pack.particlePresets[0].config;
	assert.equal(config.particleCount, 500);
	assert.equal(config.speed, 0);
	assert.deepEqual(config.size, { min: 50, max: 50 }, "max is never under min");
	assert.deepEqual(config.opacity, { start: 1, end: 0 });
	assert.equal(config.emissionRate, 1);

	assert.equal(pack.svgAnimations[0].duration, 10);
	assert.deepEqual(pack.pipPresets[0].position, { x: -1, y: 1 });
	assert.deepEqual(pack.pipPresets[0].scale, { x: 0.05, y: 2 });

	const settings = pack.exportPresets[0].settings as { width: number; height: number; frameRate: number; quality: number; bitrate: number };
	assert.equal(settings.width, 8192);
	assert.equal(settings.height, 722, "dimensions are even");
	assert.equal(settings.frameRate, 120);
	assert.equal(settings.quality, 1);
	assert.equal(settings.bitrate, 100);
	assert.equal(pack.sounds[0].duration, 0);
	assert.equal(pack.sounds[0].bpm, 300);
}

// ── the ranges cover everything that ships ─────────────────────────────────

{
	const strip = <T extends object>(preset: T, drop: string[]): Record<string, unknown> =>
		Object.fromEntries(Object.entries(preset).filter(([key]) => !drop.includes(key)));
	const asPack = (family: string, items: unknown[]) => ({ ...base(), id: "builtin.check", [family]: items });
	const video = ALL_EXPORT_PRESETS.filter((p) => "codec" in p.settings || !("width" in p.settings));

	const pack = ok(
		{
			...asPack("filterLooks", FILTER_PRESETS),
			particlePresets: PARTICLE_PRESETS,
			pipPresets: PIP_PRESETS,
			motionPresets: BUILT_IN_MOTION_PRESETS,
			exportPresets: video.map((p) => strip(p, ["icon"])),
		},
	);
	const local = (id: string) => id.slice("builtin/".length);
	assert.deepEqual(pack.filterLooks.map((p) => ({ ...p, id: local(p.id) })), FILTER_PRESETS, "no built-in look is changed by the pack's ranges");
	assert.deepEqual(pack.particlePresets.map((p) => ({ ...p, id: local(p.id) })), PARTICLE_PRESETS, "no built-in particle preset is changed");
	assert.deepEqual(pack.pipPresets.map((p) => ({ ...p, id: local(p.id) })), PIP_PRESETS, "no built-in layout is changed");
	assert.deepEqual(pack.motionPresets.map((p) => ({ ...p, id: local(p.id) })), BUILT_IN_MOTION_PRESETS, "no built-in motion preset is changed");
	assert.deepEqual(
		pack.exportPresets.map((p) => ({ ...p, id: local(p.id) })),
		video.map((p) => strip(p, ["icon"])),
		"no built-in export preset is changed",
	);
}

// ── install / uninstall ────────────────────────────────────────────────────

{
	const before = {
		filter: FILTER_PRESETS.map((p) => p.id),
		particle: PARTICLE_PRESETS.map((p) => p.id),
		pip: PIP_PRESETS.map((p) => p.id),
		svg: SVG_ANIMATION_PRESETS.map((p) => p.id),
		motion: listAvailablePresets().map((p) => p.id),
		exports: exportPresetsManager.getAllPresets().map((p) => p.id),
		pipIds: [...PIP_PRESET_IDS],
	};
	let exportNotified = 0;
	const offExport = exportPresetsManager.subscribe(() => exportNotified++);

	const pack = ok(full());
	const done = installPresetPack(pack);
	assert.ok(done.ok, done.ok ? "" : done.error);
	assert.equal(done.counts.filterLooks, 1);
	assert.deepEqual(listInstalledPresetPacks().map((p) => p.id), ["acme.looks"]);

	// Built-ins first and untouched; the pack's presets after them.
	assert.deepEqual(filterPresetRegistry.list().map((p) => p.id), [...before.filter, "acme/warm-film"]);
	assert.deepEqual(FILTER_PRESETS.map((p) => p.id), before.filter, "the exported array is still the built-ins");
	assert.deepEqual(getAllPresets().map((p) => p.id), [...before.filter, "acme/warm-film"]);
	assert.equal(getPresetsByCategory("vintage").at(-1)?.id, "acme/warm-film");
	assert.deepEqual(particlePresetRegistry.list().map((p) => p.id), [...before.particle, "acme/embers"]);
	assert.deepEqual(PARTICLE_PRESETS.map((p) => p.id), before.particle);
	assert.deepEqual(pipPresetRegistry.list().map((p) => p.id), [...before.pip, "acme/lower-third"]);
	assert.deepEqual([...PIP_PRESET_IDS], before.pipIds, "the ids a tool schema lists do not move");
	assert.deepEqual(svgAnimationPresetRegistry.list().map((p) => p.id), [...before.svg, "acme/slow-draw"]);
	assert.deepEqual(listAvailablePresets().map((p) => p.id), [...before.motion, "acme/drop-in"]);
	assert.deepEqual(exportPresetsManager.getAllPresets().map((p) => p.id), [...before.exports, "acme/square-hd"]);
	assert.equal(exportNotified, 1, "the export dialog's manager hears about pack presets");
	assert.equal(exportPresetsManager.isCustomPreset("acme/square-hd"), false);
	assert.equal(lutPresetRegistry.get("acme/identity")?.name, "Identity");
	assert.equal(loadMotionPreset("acme/drop-in")?.name, "Drop In");
	assert.equal(getPipPreset("acme/lower-third")?.kind, "corner");

	// Applying copies plain values into the clip; nothing refers back to the pack.
	const look = getPresetById("acme/warm-film")!;
	const stack = buildFilterPresetEffects(look, 0.5).map((effect, i) => ({ id: `e${i}`, ...effect }));
	assert.equal(matchFilterPreset(stack)?.preset.id, "acme/warm-film", "an applied pack look is recognised on the clip");
	const fx = createEffectFromPreset("acme/embers", "fx", "clip", 0, 2)!;
	assert.equal(fx.config.particleCount, 80);
	fx.config.colors.push("#000000");
	fx.config.size.min = 99;
	assert.deepEqual(particlePresetRegistry.get("acme/embers")?.config.colors, ["#ff6600"], "the effect owns its config");
	assert.notEqual(particlePresetRegistry.get("acme/embers")?.config.size.min, 99);
	const canvas = { width: 1920, height: 1080 };
	const transform = resolvePipPreset(getPipPreset("acme/lower-third")!, canvas);
	assert.equal(matchPipPreset(transform, canvas)?.id, "acme/lower-third");
	assert.deepEqual(svgAnimationFromPreset(svgAnimationPresetRegistry.get("acme/slow-draw")!), {
		type: "draw",
		duration: 2.5,
		easing: "cubic-bezier(0.2, 0, 0, 1)",
	});

	// Catalogues: any library instance lists pack stickers after its own.
	const library = new StickerLibrary();
	library.addSticker({ id: "own", name: "Own", category: "custom", imageUrl: PNG });
	assert.deepEqual(library.getAllStickers().map((s) => s.id), ["own", "acme/dot"]);
	assert.equal(library.searchStickers("tiny")[0]?.id, "acme/dot");
	assert.equal(library.getSticker("acme/dot")?.imageUrl, PNG);
	const blip = soundCatalogRegistry.get("acme/blip")!;
	assert.equal(blip.isBuiltin, false);
	assert.equal(blip.downloadUrl, MP3);
	const blob = dataUrlToBlob(blip.downloadUrl)!;
	assert.equal(blob.type, "audio/mpeg");
	assert.equal(blob.size, 10);

	// A second install of the same pack, and a pack whose ids collide.
	const again = installPresetPack(pack);
	assert.ok(!again.ok && /already installed/.test(again.error));
	const rival = ok({
		...base(),
		id: "acme.more",
		pipPresets: [{ id: "fresh", name: "Fresh", kind: "center", position: { x: 0, y: 0 }, scale: { x: 0.4, y: 0.4 } }],
		filterLooks: [{ ...full().filterLooks[0] }],
	});
	const clash = installPresetPack(rival);
	assert.ok(!clash.ok && /"acme\/warm-film" is already registered/.test(clash.error), "a colliding id is refused");
	assert.equal(pipPresetRegistry.has("acme/fresh"), false, "and nothing of the refused pack stays behind");
	assert.equal(getPresetById("acme/warm-film"), look, "the first pack's preset is untouched");
	assert.deepEqual(listInstalledPresetPacks().map((p) => p.id), ["acme.looks"]);

	// A value that never went through the parser is held to the same rules.
	const forged = installPresetPack({ ...pack, id: "acme.forged", stickers: [{ ...pack.stickers[0], imageUrl: "https://example.com/a.png" }] });
	assert.ok(!forged.ok && /data: URL/.test(forged.error));

	assert.equal(uninstallPresetPack("acme.looks"), true);
	assert.equal(uninstallPresetPack("acme.looks"), false);
	assert.deepEqual(filterPresetRegistry.list().map((p) => p.id), before.filter);
	assert.deepEqual(particlePresetRegistry.list().map((p) => p.id), before.particle);
	assert.deepEqual(pipPresetRegistry.list().map((p) => p.id), before.pip);
	assert.deepEqual(svgAnimationPresetRegistry.list().map((p) => p.id), before.svg);
	assert.deepEqual(listAvailablePresets().map((p) => p.id), before.motion);
	assert.deepEqual(exportPresetsManager.getAllPresets().map((p) => p.id), before.exports);
	assert.equal(exportPresetRegistry.registered().length, 0);
	assert.equal(lutPresetRegistry.list().length, 0);
	assert.equal(stickerCatalogRegistry.list().length, 0);
	assert.equal(soundCatalogRegistry.list().length, 0);
	assert.deepEqual(listInstalledPresetPacks(), []);
	// The clip keeps the values; only the "which look is this" label goes.
	assert.equal(matchFilterPreset(stack), null);
	assert.equal(stack[0].params.value, 1.05, "the copied values stay on the clip");
	offExport();
}

// ── remembered across reloads ──────────────────────────────────────────────

{
	const store = new Map<string, string>();
	const storage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
		removeItem: (key: string) => void store.delete(key),
	};

	const added = addPresetPack(JSON.stringify(full()), storage);
	assert.ok(added.ok && added.persisted);
	assert.ok(store.get(INSTALLED_PRESET_PACKS_KEY)?.includes("acme/warm-film"));
	assert.deepEqual(loadInstalledPresetPacks(storage), { installed: ["acme.looks"], failed: [] }, "loading again changes nothing");
	assert.equal(filterPresetRegistry.registered().length, 1);

	// A reload: the registries start empty and storage brings the pack back.
	uninstallPresetPack("acme.looks");
	assert.equal(getPresetById("acme/warm-film"), undefined);
	assert.deepEqual(loadInstalledPresetPacks(storage).installed, ["acme.looks"]);
	assert.equal(getPresetById("acme/warm-film")?.name, "Warm Film");

	assert.equal(removePresetPack("acme.looks", storage), true);
	assert.equal(store.has(INSTALLED_PRESET_PACKS_KEY), false);
	assert.equal(getPresetById("acme/warm-film"), undefined);

	// What is stored is checked again on the way in.
	store.set(INSTALLED_PRESET_PACKS_KEY, JSON.stringify([{ ...full(), id: "acme.old", packVersion: 0 }, "junk"]));
	const loaded = loadInstalledPresetPacks(storage);
	assert.deepEqual(loaded.installed, []);
	assert.deepEqual(loaded.failed.map((f) => f.id), ["acme.old", "unknown"]);
	store.set(INSTALLED_PRESET_PACKS_KEY, "{not json");
	assert.deepEqual(loadInstalledPresetPacks(storage), { installed: [], failed: [] });

	// No storage (the server, a blocked frame): the pack works for the session.
	assert.deepEqual(loadInstalledPresetPacks(null), { installed: [], failed: [] });
	const session = addPresetPack(full(), null);
	assert.ok(session.ok && session.persisted === false);
	assert.equal(removePresetPack("acme.looks", null), true);
	const fullQuota = { ...storage, setItem: () => { throw new Error("QuotaExceededError"); } };
	const unsaved = addPresetPack(full(), fullQuota);
	assert.ok(unsaved.ok && unsaved.persisted === false, "a full quota does not lose the install");
	removePresetPack("acme.looks", storage);
}

console.log("preset-packs: all assertions passed");
