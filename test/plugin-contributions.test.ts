/**
 * What a plugin adds to the editor's menus from its plugin.json alone
 * (`contributes.captionStyles`, `presets`, `fonts`, `streamDestinations`,
 * `textAnimations`, `captionAnimations`, `transitions`):
 *
 * - the manifest's part (lib/desktop/plugin-manifest.ts): what is accepted,
 *   and every refusal;
 * - the registries' part
 *   (packages/actioneditor-editor/services/plugins/contributions.ts): data is
 *   registered while the plugin is on and holds `editor.presets`, taken out
 *   when it is switched off, blocked, removed or loses the grant, and one
 *   entry that is refused does not stop the others;
 * - a livestream player registers only what a saved template can name.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getCaptionAnimation, getCaptionStyle, getTextAnimation, getTransition } from "@actioneditor/core";
import {
	PLUGIN_CONTRIBUTION_MAX_CHARS,
	PLUGIN_CONTRIBUTIONS_MAX_CHARS,
	PLUGIN_DATA_CONTRIBUTIONS,
	PLUGIN_FIXED_PERMISSIONS,
	PLUGIN_MAX_CAPTION_ANIMATIONS,
	PLUGIN_MAX_CAPTION_STYLES,
	PLUGIN_MAX_FONTS,
	PLUGIN_MAX_PRESET_FAMILIES,
	PLUGIN_MAX_PRESETS_PER_FAMILY,
	PLUGIN_MAX_STREAM_DESTINATIONS,
	PLUGIN_MAX_TEXT_ANIMATIONS,
	PLUGIN_MAX_TRANSITIONS,
	PLUGIN_PRESETS_ID_MAX,
	PLUGIN_PRESETS_PERMISSION,
	type PluginContributes,
	parsePluginManifest,
	pluginAddsData,
	pluginClipKindId,
	pluginContributionId,
	pluginContributionOwner,
	pluginDataContributionCounts,
	pluginDataRows,
} from "../lib/desktop/plugin-manifest";
import { pluginPermissionText } from "../lib/desktop/plugin-permission-text";
import { fontCategories, registeredFont } from "../lib/fonts/font-packs";
import { ALL_STREAM_DESTINATIONS, isStreamDestinationId, streamDestination } from "../lib/livestream/destinations";
import { getInstalledPresetPack, PRESET_PACK_FAMILIES } from "../lib/presets/pack";
import { filterPresetRegistry } from "../packages/actioneditor-core/src/video/filter-presets";
import {
	clearPluginContributions,
	PLAYER_DATA_CONTRIBUTIONS,
	type PluginContributionSource,
	pluginContributionsOf,
	pluginFontPackId,
	pluginPresetPackId,
	syncPluginContributions,
} from "../packages/actioneditor-editor/services/plugins/contributions";

const ID = "com.example.looks";
const OWNER = "plugin-com-example-looks";

const LOOK = { name: "neon", label: "Neon", style: { fontFamily: "Inter", fontSize: 48, color: "#39ff14", animation: { style: "karaoke" } } };
const TEXT_ANIMATION = {
	name: "rise",
	label: "Rise",
	spec: { unit: "word", stagger: 0.05, in: { easing: "easeOutCubic", tracks: { opacity: [{ at: 0, value: 0 }, { at: 1, value: 1 }], offsetY: [{ at: 0, value: 40 }, { at: 1, value: 0 }] } } },
};
const CAPTION_ANIMATION = { name: "glow", label: "Glow", spec: { show: "all", states: { upcoming: { opacity: 0.4 }, active: { scale: 1.2, color: "highlight" } } } };
const TRANSITION = {
	name: "swipe",
	label: "Swipe",
	spec: { defaultDuration: 0.6, layers: [{ source: "outgoing" }, { source: "incoming", x: [[0, 1], [1, 0]] }] },
};
const FONT = { family: "Example Sans", src: "https://fonts.example.com/example-sans.woff2" };
const DESTINATION = {
	name: "studio",
	label: "Studio server",
	ingest: { url: "rtmps://live.example.com:443/app", protocol: "rtmps", requiresTls: true },
	keyHelp: { label: "Stream key", whereToFindUrl: "https://example.com/live/key", placeholder: "sk_…" },
	limits: { maxBitrateKbps: 6000, maxResolution: "1920x1080", keyframeSeconds: 2 },
};
const PRESETS = {
	filterLooks: [{ id: "warm", name: "Warm", category: "cinematic", effects: [{ type: "brightness", params: { value: 0.1 } }] }],
};

const ALL: PluginContributes = {
	captionStyles: [LOOK],
	presets: PRESETS,
	fonts: [FONT],
	streamDestinations: [DESTINATION],
	textAnimations: [TEXT_ANIMATION],
	captionAnimations: [CAPTION_ANIMATION],
	transitions: [TRANSITION],
};

function manifest(contributes: unknown, permissions: string[] = [PLUGIN_PRESETS_PERMISSION], id = ID) {
	return parsePluginManifest({ id, name: "Looks", version: "1.2.0", apiVersion: 1, author: "Example Co", main: "index.html", permissions, contributes });
}

function accepted(contributes: unknown, permissions?: string[], id?: string): PluginContributes {
	const parsed = manifest(contributes, permissions, id);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	return parsed.manifest.contributes;
}

function refused(contributes: unknown, sentence: RegExp, permissions?: string[], id?: string): void {
	const parsed = manifest(contributes, permissions, id);
	assert.ok(!parsed.ok, `accepted, and should be refused with ${sentence}`);
	assert.match(parsed.error, sentence);
	// One plain sentence: one line, ending in a full stop.
	assert.ok(!parsed.error.includes("\n") && /[.]$/.test(parsed.error), parsed.error);
}

// ---------------------------------------------------------------- the manifest

test("editor.presets is a permission with a sentence, and the seven keys are the data a manifest adds", () => {
	assert.equal(PLUGIN_PRESETS_PERMISSION, "editor.presets");
	assert.ok((PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes("editor.presets"));
	assert.deepEqual(pluginPermissionText("editor.presets"), { key: "editorPresets", values: {} });
	assert.deepEqual([...PLUGIN_DATA_CONTRIBUTIONS], ["captionStyles", "presets", "fonts", "streamDestinations", "textAnimations", "captionAnimations", "transitions"]);
});

test("ids: everything a plugin adds carries the clip kinds' prefix", () => {
	assert.equal(pluginContributionId(ID, "neon"), `${OWNER}/neon`);
	assert.equal(pluginContributionId(ID, "neon"), pluginClipKindId(ID, "neon"));
	assert.equal(pluginContributionOwner(ID), OWNER);
	assert.equal(pluginPresetPackId(ID), `${OWNER}.presets`);
	assert.equal(pluginFontPackId(ID), `${OWNER}/fonts`);
	assert.ok(isStreamDestinationId(`${OWNER}/studio`), "a stream destination may carry a plugin's id");
});

test("manifest: all seven keys are accepted and come out as they went in", () => {
	const contributes = accepted(ALL);
	assert.deepEqual(contributes, ALL);
	// A copy: changing what was parsed does not change what was read.
	assert.notEqual(contributes.captionStyles?.[0].style, LOOK.style);
	assert.deepEqual(pluginDataContributionCounts(contributes), { captionStyles: 1, presets: 1, fonts: 1, streamDestinations: 1, textAnimations: 1, captionAnimations: 1, transitions: 1 });
	assert.deepEqual(
		pluginDataRows(contributes).map((row) => [row.kind, row.names]),
		[
			["captionStyles", ["Neon"]],
			["presets", ["Warm"]],
			["fonts", ["Example Sans (fonts.example.com)"]],
			["streamDestinations", ["Studio server"]],
			["textAnimations", ["Rise"]],
			["captionAnimations", ["Glow"]],
			["transitions", ["Swipe"]],
		],
	);
	assert.deepEqual(pluginDataRows({}), []);
	// Each one alone, and each at its limit.
	for (const key of PLUGIN_DATA_CONTRIBUTIONS) accepted({ [key]: ALL[key] });
	const many = (count: number, item: { name: string }) => Array.from({ length: count }, (_, i) => ({ ...item, name: `n${i}` }));
	accepted({ captionStyles: many(PLUGIN_MAX_CAPTION_STYLES, LOOK) });
	accepted({ textAnimations: many(PLUGIN_MAX_TEXT_ANIMATIONS, TEXT_ANIMATION) });
	accepted({ captionAnimations: many(PLUGIN_MAX_CAPTION_ANIMATIONS, CAPTION_ANIMATION) });
	accepted({ transitions: many(PLUGIN_MAX_TRANSITIONS, TRANSITION) });
	accepted({ streamDestinations: many(PLUGIN_MAX_STREAM_DESTINATIONS, DESTINATION) });
	accepted({ fonts: Array.from({ length: PLUGIN_MAX_FONTS }, (_, i) => ({ family: `Face ${i}`, src: FONT.src })) });
	// A destination whose address the person pastes, with no key page.
	accepted({ streamDestinations: [{ name: "paste", label: "Paste", ingest: { url: "", protocol: "rtmp", requiresTls: false }, keyHelp: { label: "Key", whereToFindUrl: "", placeholder: "" } }] });
});

test("manifest: each key needs editor.presets", () => {
	for (const key of PLUGIN_DATA_CONTRIBUTIONS) {
		refused({ [key]: ALL[key] }, /has not asked for the "editor\.presets" permission/, []);
		refused({ [key]: ALL[key] }, /has not asked for the "editor\.presets" permission/, ["clips.kinds", "ui.builtins"]);
	}
	// The permission alone, with nothing added, is fine: it opens no call.
	accepted({});
});

test("manifest: a tool server cannot add data", () => {
	const parsed = parsePluginManifest({
		id: "com.example.tools",
		name: "Tools",
		version: "1.0.0",
		apiVersion: 1,
		author: "Example Co",
		permissions: ["network:mcp.example.com", PLUGIN_PRESETS_PERMISSION],
		contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp" }], transitions: [TRANSITION] },
	});
	assert.ok(!parsed.ok);
	assert.match(parsed.error, /A tool server only brings tools/);
});

test("manifest: named entries are refused for a bad name, a repeat, a missing label, an unknown field, too many", () => {
	for (const [key, item, max, where] of [
		["captionStyles", LOOK, PLUGIN_MAX_CAPTION_STYLES, /A caption look has "zz"/],
		["textAnimations", TEXT_ANIMATION, PLUGIN_MAX_TEXT_ANIMATIONS, /A described entry of the text animations has "zz"/],
		["captionAnimations", CAPTION_ANIMATION, PLUGIN_MAX_CAPTION_ANIMATIONS, /A described entry of the caption animations has "zz"/],
		["transitions", TRANSITION, PLUGIN_MAX_TRANSITIONS, /A described entry of the transitions has "zz"/],
		["streamDestinations", DESTINATION, PLUGIN_MAX_STREAM_DESTINATIONS, /A stream destination has "zz"/],
	] as const) {
		refused({ [key]: item }, /must be a list/);
		refused({ [key]: ["x"] }, /must have a name/);
		for (const name of ["Neon", "9lives", "has space", "a/b", "plugin.x", "", 7, "a".repeat(33)]) refused({ [key]: [{ ...item, name }] }, /is not a usable name/);
		refused({ [key]: [item, item] }, /is listed twice/);
		refused({ [key]: [{ ...item, label: "" }] }, /is empty/);
		refused({ [key]: [{ ...item, label: "a\nb" }] }, /line break or a hidden character/);
		refused({ [key]: [{ ...item, label: "x".repeat(81) }] }, /longer than 80 characters/);
		refused({ [key]: [{ ...item, zz: 1 }] }, where);
		refused({ [key]: Array.from({ length: max + 1 }, (_, i) => ({ ...item, name: `n${i}` })) }, new RegExp(`more than ${max} entries`));
		// The id a project saves may be 80 characters, as for a clip kind.
		const long = `com.example.${"a".repeat(60)}`;
		refused({ [key]: [{ ...item, name: "a".repeat(20) }] }, /are too long together/, undefined, long);
	}
});

test("manifest: a style or a spec must be an object of plain data, 8 KB at most", () => {
	for (const style of [undefined, null, "x", 7, []]) refused({ captionStyles: [{ ...LOOK, style }] }, /The style of the caption look "neon" must be an object/);
	refused({ captionStyles: [{ ...LOOK, style: { note: "x".repeat(PLUGIN_CONTRIBUTION_MAX_CHARS) } }] }, /is larger than 8192 characters/);
	for (const spec of [undefined, null, "x", []]) refused({ transitions: [{ ...TRANSITION, spec }] }, /The spec of "swipe" in the transitions must be an object/);
	refused({ textAnimations: [{ ...TEXT_ANIMATION, spec: { description: "x".repeat(PLUGIN_CONTRIBUTION_MAX_CHARS) } }] }, /is larger than 8192 characters/);
	const loop: Record<string, unknown> = {};
	loop.self = loop;
	refused({ captionAnimations: [{ ...CAPTION_ANIMATION, spec: loop }] }, /must be plain data/);
});

test("manifest: fonts are a family and an https address", () => {
	refused({ fonts: FONT }, /must be a list/);
	refused({ fonts: ["x"] }, /Each font must have a family/);
	refused({ fonts: [{ ...FONT, weight: 700 }] }, /A font has "weight"/);
	refused({ fonts: [{ ...FONT, family: "" }] }, /A font's family is empty/);
	refused({ fonts: [{ ...FONT, family: "x".repeat(65) }] }, /longer than 64 characters/);
	refused({ fonts: [FONT, { ...FONT, family: "example sans" }] }, /is listed twice/);
	for (const src of ["http://fonts.example.com/a.woff2", "fonts/a.woff2", "data:font/woff2;base64,AAAA", "file:///a.woff2", "blob:https://example.com/1", "https://user:pw@fonts.example.com/a.woff2", "not an address", 7, undefined]) {
		refused({ fonts: [{ ...FONT, src }] }, /must be (a plain https address|text)/);
	}
	refused({ fonts: Array.from({ length: PLUGIN_MAX_FONTS + 1 }, (_, i) => ({ family: `Face ${i}`, src: FONT.src })) }, /more than 16 entries/);
});

test("manifest: a stream destination's fields are checked for their shape", () => {
	const d = (change: Record<string, unknown>) => ({ streamDestinations: [{ ...DESTINATION, ...change }] });
	refused(d({ ingest: "rtmp://x" }), /The ingest of the stream destination "studio" must be/);
	refused(d({ ingest: { ...DESTINATION.ingest, zz: 1 } }), /The ingest of the stream destination "studio" has "zz"/);
	refused(d({ ingest: { ...DESTINATION.ingest, url: 7 } }), /The server address of .* must be text/);
	refused(d({ ingest: { ...DESTINATION.ingest, protocol: 7 } }), /The protocol of .* must be "rtmp" or "rtmps"/);
	refused(d({ ingest: { ...DESTINATION.ingest, requiresTls: "yes" } }), /requiresTls of .* must be true or false/);
	refused(d({ keyHelp: undefined }), /The keyHelp of the stream destination "studio" must be/);
	refused(d({ keyHelp: { ...DESTINATION.keyHelp, zz: 1 } }), /The keyHelp of the stream destination "studio" has "zz"/);
	refused(d({ keyHelp: { ...DESTINATION.keyHelp, label: "" } }), /The key's label in .* is empty/);
	refused(d({ keyHelp: { ...DESTINATION.keyHelp, whereToFindUrl: 7 } }), /The key page of .* must be text/);
	refused(d({ limits: [] }), /The limits of .* must be an object/);
	refused(d({ limits: { zz: 1 } }), /The limits of the stream destination "studio" has "zz"/);
	refused(d({ limits: { maxBitrateKbps: "fast" } }), /maxBitrateKbps of .* must be a number/);
	refused(d({ limits: { maxBitrateKbps: 0 } }), /maxBitrateKbps of .* must be above 0/);
	refused(d({ limits: { maxResolution: "big" } }), /must be written like 1920x1080/);
	refused(d({ limits: { keyframeSeconds: 0 } }), /keyframeSeconds of .* must be above 0/);
	// A validateKey is code: plugin.json has no place for one.
	refused(d({ validateKey: "key.startsWith('x')" }), /A stream destination has "validateKey"/);
});

test("manifest: presets are lists by family, small, and the plugin's id must leave room for the pack's", () => {
	for (const presets of [[], "x", 7, null]) refused({ presets }, /The presets must be an object with a list for each family/);
	refused({ presets: { filterLooks: "x" } }, /The presets in filterLooks must be a list/);
	refused({ presets: { filterLooks: ["x"] } }, /A preset in filterLooks must be an object/);
	refused({ presets: { "filter looks": [] } }, /is not a family of presets/);
	refused({ presets: { filterLooks: Array.from({ length: PLUGIN_MAX_PRESETS_PER_FAMILY + 1 }, () => ({})) } }, /more than 100 entries/);
	refused({ presets: Object.fromEntries(Array.from({ length: PLUGIN_MAX_PRESET_FAMILIES + 1 }, (_, i) => [`family${i}`, []])) }, /more than 16 families/);
	const atLimit = `com.example.${"a".repeat(PLUGIN_PRESETS_ID_MAX - 12)}`;
	assert.equal(atLimit.length, PLUGIN_PRESETS_ID_MAX);
	accepted({ presets: PRESETS }, undefined, atLimit);
	refused({ presets: PRESETS }, /The plugin's id is too long to add presets: it may take 45 characters/, undefined, `${atLimit}a`);
	// A family this editor's packs do not have is a matter for the pack's own parser, when the plugin is switched on.
	accepted({ presets: { someNewFamily: [{ id: "x" }] } });
});

test("manifest: everything a plugin adds together has a size limit", () => {
	const big = (name: string) => ({ ...LOOK, name, style: { note: "x".repeat(PLUGIN_CONTRIBUTION_MAX_CHARS - 200) } });
	const looks = Array.from({ length: 6 }, (_, i) => big(`a${i}`));
	accepted({ captionStyles: looks });
	refused({ captionStyles: looks, transitions: [{ ...TRANSITION, spec: { note: "x".repeat(PLUGIN_CONTRIBUTION_MAX_CHARS - 200) } }] }, new RegExp(`larger than ${PLUGIN_CONTRIBUTIONS_MAX_CHARS} characters`));
});

// ---------------------------------------------------------------- the registries

function plugin(change: Partial<PluginContributionSource> = {}): PluginContributionSource {
	return { id: ID, name: "Looks", version: "1.2.0", author: "Example Co", enabled: true, grants: [PLUGIN_PRESETS_PERMISSION], contributes: accepted(ALL), ...change };
}

const IDS = {
	look: `${OWNER}/neon`,
	text: `${OWNER}/rise`,
	caption: `${OWNER}/glow`,
	transition: `${OWNER}/swipe`,
	destination: `${OWNER}/studio`,
	preset: `${OWNER}/warm`,
};

/** Which of the seven families the plugin has in the registries now. */
function present(): Record<string, boolean> {
	return {
		captionStyles: !!getCaptionStyle(IDS.look),
		presets: !!getInstalledPresetPack(pluginPresetPackId(ID)) && !!filterPresetRegistry.get(IDS.preset),
		fonts: registeredFont(FONT.family)?.packId === pluginFontPackId(ID),
		streamDestinations: ALL_STREAM_DESTINATIONS.some((p) => p.id === IDS.destination),
		textAnimations: !!getTextAnimation(IDS.text),
		captionAnimations: !!getCaptionAnimation(IDS.caption),
		transitions: !!getTransition(IDS.transition),
	};
}
const every = (on: boolean) => Object.fromEntries(PLUGIN_DATA_CONTRIBUTIONS.map((key) => [key, on]));

test("pluginAddsData: on, not blocked, holding the grant, and adding something", () => {
	assert.equal(pluginAddsData(plugin()), true);
	assert.equal(pluginAddsData(plugin({ enabled: false })), false);
	assert.equal(pluginAddsData(plugin({ grants: ["clips.kinds"] })), false);
	assert.equal(pluginAddsData(plugin({ blocked: { reason: "" } })), false);
	assert.equal(pluginAddsData(plugin({ contributes: {} })), false);
	assert.equal(pluginAddsData(plugin({ contributes: { commands: [{ id: "a", label: "A" }] } })), false);
});

test("registries: all seven families are registered when the plugin is on, under the plugin's ids", async () => {
	await clearPluginContributions();
	assert.deepEqual(present(), every(false));
	const log: string[] = [];
	await syncPluginContributions([plugin()], { log: (id, level, text) => log.push(`${id} ${level} ${text}`) });
	assert.deepEqual(log, []);
	assert.deepEqual(present(), every(true));
	assert.equal(getCaptionStyle(IDS.look)?.label, "Neon");
	assert.equal(getTextAnimation(IDS.text)?.label, "Rise");
	assert.equal(getCaptionAnimation(IDS.caption)?.label, "Glow");
	assert.equal(getTransition(IDS.transition)?.label, "Swipe");
	assert.equal(getTransition(IDS.transition)?.defaultDuration, 0.6);
	// The destination is the manifest's data and nothing else: no function came with it.
	const destination = streamDestination(IDS.destination);
	assert.equal(destination.label, "Studio server");
	assert.equal(destination.ingest.url, DESTINATION.ingest.url);
	assert.equal(destination.validateKey, undefined);
	// The fonts are one category of the picker, named after the plugin.
	assert.deepEqual(fontCategories().Looks, [FONT.family]);
	// The preset pack is the plugin: its owner, name, author and version.
	const pack = getInstalledPresetPack(pluginPresetPackId(ID));
	assert.equal(pack?.name, "Looks");
	assert.equal(pack?.author, "Example Co");
	assert.equal(pack?.version, "1.2.0");
	assert.equal(pack?.filterLooks[0].id, IDS.preset);
	assert.deepEqual(pluginContributionsOf(ID), {
		captionStyles: [IDS.look],
		textAnimations: [IDS.text],
		captionAnimations: [IDS.caption],
		transitions: [IDS.transition],
		fonts: [FONT.family],
		streamDestinations: [IDS.destination],
		presets: [IDS.preset],
	});
});

test("registries: the same list again changes nothing, and a reload with a changed manifest does not find its ids taken", async () => {
	await clearPluginContributions();
	await syncPluginContributions([plugin()]);
	const before = getTransition(IDS.transition);
	await syncPluginContributions([plugin()]);
	assert.equal(getTransition(IDS.transition), before, "not registered a second time");
	// An update: the same names with other data, one name gone, one new.
	const log: string[] = [];
	const next = accepted({ ...ALL, captionStyles: [{ ...LOOK, label: "Neon 2", style: { ...LOOK.style, color: "#ffffff" } }], transitions: [{ ...TRANSITION, name: "swoosh" }] });
	await syncPluginContributions([plugin({ version: "1.3.0", contributes: next })], { log: (_id, _level, text) => log.push(text) });
	assert.deepEqual(log, []);
	assert.equal(getCaptionStyle(IDS.look)?.label, "Neon 2");
	assert.equal(getTransition(IDS.transition), undefined);
	assert.ok(getTransition(`${OWNER}/swoosh`));
	assert.equal(getInstalledPresetPack(pluginPresetPackId(ID))?.version, "1.3.0");
	await clearPluginContributions();
	assert.equal(getTransition(`${OWNER}/swoosh`), undefined);
});

test("registries: switched off, blocked, the grant taken back or removed from the list, everything is taken out", async () => {
	for (const [what, list] of [
		["switched off", [plugin({ enabled: false })]],
		["blocked", [plugin({ blocked: { reason: "It was blocked." } })]],
		["the grant taken back", [plugin({ grants: [] })]],
		["removed", []],
	] as const) {
		await syncPluginContributions([plugin()]);
		assert.deepEqual(present(), every(true), `before: ${what}`);
		await syncPluginContributions(list);
		assert.deepEqual(present(), every(false), what);
		assert.deepEqual(pluginContributionsOf(ID), {}, what);
	}
	// And one plugin going does not take another's with it.
	const other = plugin({ id: "com.example.other", name: "Other", contributes: accepted({ transitions: [TRANSITION] }, undefined, "com.example.other") });
	await syncPluginContributions([plugin(), other]);
	await syncPluginContributions([other]);
	assert.deepEqual(present(), every(false));
	assert.ok(getTransition("plugin-com-example-other/swipe"));
	await clearPluginContributions();
	assert.equal(getTransition("plugin-com-example-other/swipe"), undefined);
});

test("registries: an entry its registry refuses is left out with a line in the log, and the others are added", async () => {
	await clearPluginContributions();
	const contributes = accepted({
		captionStyles: [LOOK, { name: "broken", label: "Broken", style: { nested: { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: 1 } } } } } } } } } } } }],
		textAnimations: [{ name: "bad", label: "Bad", spec: { in: { tracks: { sparkle: [] } } } }, TEXT_ANIMATION],
		captionAnimations: [{ name: "bad", label: "Bad", spec: { show: "sometimes" } }, CAPTION_ANIMATION],
		transitions: [{ name: "bad", label: "Bad", spec: { layers: [] } }, TRANSITION],
		fonts: [{ family: "Inter", src: FONT.src }, { family: "Bad;Name", src: FONT.src }, FONT],
		streamDestinations: [
			{ ...DESTINATION, name: "web", ingest: { url: "https://example.com/live", protocol: "rtmp", requiresTls: false } },
			{ ...DESTINATION, name: "open", ingest: { ...DESTINATION.ingest, requiresTls: false } },
			{ ...DESTINATION, name: "page", keyHelp: { ...DESTINATION.keyHelp, whereToFindUrl: "javascript:alert(1)" } },
			DESTINATION,
		],
		presets: { filterLooks: [{ id: "warm", name: "Warm", category: "cinematic", effects: [{ type: "sparkle", params: {} }] }] },
	});
	const log: Array<{ id: string; level: string; text: string }> = [];
	await syncPluginContributions([plugin({ contributes })], { log: (id, level, text) => log.push({ id, level, text }) });
	// The good one of each family is there.
	assert.deepEqual(present(), { ...every(true), presets: false });
	// The bad ones are not, and each has its sentence.
	assert.equal(getCaptionStyle(`${OWNER}/broken`), undefined);
	assert.equal(getTextAnimation(`${OWNER}/bad`), undefined);
	assert.equal(getCaptionAnimation(`${OWNER}/bad`), undefined);
	assert.equal(getTransition(`${OWNER}/bad`), undefined);
	assert.equal(registeredFont("Inter"), undefined, "a built-in family is not replaced");
	assert.deepEqual(fontCategories().Looks, [FONT.family]);
	for (const name of ["web", "open", "page"]) assert.ok(!ALL_STREAM_DESTINATIONS.some((p) => p.id === `${OWNER}/${name}`), name);
	assert.equal(getInstalledPresetPack(pluginPresetPackId(ID)), undefined);
	assert.ok(log.every((line) => line.id === ID && line.level === "warn"));
	const said = log.map((line) => line.text);
	for (const start of [
		'The caption look "broken" was not added: ',
		'The text animation "bad" was not added: ',
		'The caption animation "bad" was not added: ',
		'The transition "bad" was not added: ',
		'The font "Inter" was not added: ',
		'The font "Bad;Name" was not added: ',
		'The stream destination "web" was not added: ',
		'The stream destination "open" was not added: ',
		'The stream destination "page" was not added: ',
		"The presets were not added: ",
	]) {
		assert.ok(said.some((text) => text.startsWith(start) && text.length > start.length), `no line for: ${start}\n${said.join("\n")}`);
	}
	assert.equal(said.length, 10);
	await clearPluginContributions();
	assert.deepEqual(present(), every(false));
});

test("registries: a preset family the packs do not have is refused by the pack's own parser", async () => {
	await clearPluginContributions();
	const log: string[] = [];
	await syncPluginContributions([plugin({ contributes: accepted({ presets: { someNewFamily: [{ id: "x" }] }, transitions: [TRANSITION] }) })], { log: (_id, _level, text) => log.push(text) });
	assert.equal(log.length, 1);
	assert.match(log[0], /someNewFamily/);
	assert.ok(getTransition(IDS.transition), "the transition is still added");
	await clearPluginContributions();
	// The families a manifest may name are the pack's own, read from the pack: nothing is listed twice.
	assert.ok(PRESET_PACK_FAMILIES.includes("filterLooks"));
});

test("a plugin id at the presets limit installs its pack", async () => {
	const id = `com.example.${"a".repeat(PLUGIN_PRESETS_ID_MAX - 12)}`;
	const log: string[] = [];
	await syncPluginContributions([plugin({ id, contributes: accepted({ presets: PRESETS }, undefined, id) })], { log: (_id, _level, text) => log.push(text) });
	assert.deepEqual(log, []);
	assert.equal(pluginPresetPackId(id).length, 60);
	assert.ok(getInstalledPresetPack(pluginPresetPackId(id)));
	await clearPluginContributions();
	assert.equal(getInstalledPresetPack(pluginPresetPackId(id)), undefined);
});

// ---------------------------------------------------------------- a livestream player

test("player: only what a saved template can name is registered", async () => {
	await clearPluginContributions();
	assert.deepEqual([...PLAYER_DATA_CONTRIBUTIONS], ["captionStyles", "fonts", "textAnimations", "captionAnimations", "transitions"]);
	await syncPluginContributions([plugin()], { player: true });
	assert.deepEqual(present(), { ...every(true), presets: false, streamDestinations: false });
	// Without the grant a player registers nothing, as the editor does.
	await syncPluginContributions([plugin({ grants: ["clips.kinds"] })], { player: true });
	assert.deepEqual(present(), every(false));
	await clearPluginContributions();
});

test("player: the broker passes on the data a player registers, with the grant that opens no call, and no frame for a plugin that only adds data", () => {
	const broker = readFileSync(new URL("../packages/actioneditor-editor/services/plugins/broker.ts", import.meta.url), "utf8");
	assert.match(broker, /void syncPluginContributions\(list, \{ player: now\.player, log: appendPluginLog \}\)/, "the registries are matched each time the list is read");
	assert.match(broker, /void clearPluginContributions\(\)/, "and emptied when the broker stops");
	assert.match(broker, /player: options\.clipKindsOnly === true/);
	const only = broker.slice(broker.indexOf("function clipKindsOnly"));
	assert.match(only, /PLAYER_DATA_CONTRIBUTIONS\.map/);
	assert.match(only, /pluginAddsData\(info\)/);
	assert.match(only, /hasPage: draws && info\.hasPage/);
	const browser = readFileSync(new URL("../lib/desktop/browser-plugins.ts", import.meta.url), "utf8");
	// The lists a browser page, a player and a cloud render give are in one file (lib/desktop/plugin-permission-sets.ts).
	assert.match(browser, /return drawingGrants\(permissions\)/, "a player gives the drawing grants its entry asks for");
	const sets = readFileSync(new URL("../lib/desktop/plugin-permission-sets.ts", import.meta.url), "utf8");
	assert.match(sets, /PLUGIN_DATA_PERMISSION = "editor\.presets"/);
	assert.match(sets, /DRAWING_PLUGIN_PERMISSIONS: readonly PluginFixedPermission\[\] = \[PLUGIN_DRAW_PERMISSION, PLUGIN_DATA_PERMISSION\]/);
	const browserList = /BROWSER_PLUGIN_PERMISSIONS: readonly PluginFixedPermission\[\] = \[([^\]]*)\]/.exec(sets)?.[1] ?? "";
	assert.ok(browserList.includes('"editor.presets"'), "a plugin kept by a browser page may hold editor.presets");
});

test("player: a template's registered ids are waited for like its clip kinds", async () => {
	const { unregisteredIds, waitForRegisteredIds } = await import("../packages/actioneditor-editor/services/plugins/player-kinds");
	await clearPluginContributions();
	const ids = { transitions: [IDS.transition, "crossfade"], textAnimations: [IDS.text, "fade"], captionAnimations: [IDS.caption, "karaoke"] };
	assert.deepEqual(unregisteredIds(ids), [IDS.transition, IDS.text, IDS.caption]);
	assert.equal(await waitForRegisteredIds(ids, 20), false);
	const waiting = waitForRegisteredIds(ids, 5_000);
	await syncPluginContributions([plugin()], { player: true });
	assert.equal(await waiting, true);
	assert.deepEqual(unregisteredIds(ids), []);
	assert.equal(await waitForRegisteredIds(ids, 0), true);
	await clearPluginContributions();
});
