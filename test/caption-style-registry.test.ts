/**
 * Caption looks and caption animations: one table, one default, two registries.
 *
 * The values below are what each consumer of the table must see. They began as
 * dumps of four hand-kept copies (core's subtitle-engine.ts, the editor's
 * stores/project/subtitle-helpers.ts and inspector/CaptionStyleSection.tsx,
 * and lib/caption/subtitle-builder.ts). Since then the faults those copies
 * carried have been fixed, and the tests here pin the fixed behaviour:
 *
 * - every look names an animation the renderer draws (two named none);
 * - the store's unread list of presets is gone, and SubtitleEngine's
 *   `default` is another name for its `classic`, not a second copy;
 * - there is one default for a new caption where there were three;
 * - the pipeline's settings list the registry's looks.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	CAPTION_PRESETS,
	DEFAULT_SUBTITLE_SETTINGS,
	PIPELINE_ANIMATION_STYLES,
	buildCaptionStyleFromSettings,
	buildSubtitle,
	captionAnimationId,
	getColorsFromPreset,
	groupWordsIntoSubtitles,
	listCaptionPresets,
	listPipelineAnimationStyles,
} from "../lib/caption/subtitle-builder";
import {
	CAPTION_ANIMATION_STYLES,
	type CaptionAnimation,
	captionAnimationIdFor,
	captionAnimationStyleName,
	getAnimationStyleDisplayName,
	getCaptionAnimation,
	listCaptionAnimations,
	onCaptionAnimationsChanged,
	registerCaptionAnimation,
	renderAnimatedCaption,
	unregisterCaptionAnimation,
} from "../packages/actioneditor-core/src/text/caption-animation-renderer";
import {
	BUILTIN_CAPTION_STYLES,
	DEFAULT_CAPTION_LOOK,
	DEFAULT_CAPTION_STYLE,
	DEFAULT_SUBTITLE_STYLE,
	builtinCaptionStyles,
	captionStylePreview,
	captionStyleToSubtitleStyle,
	defaultCaptionStyle,
} from "../packages/actioneditor-core/src/text/caption-style-presets";
import {
	CAPTION_STYLE_BUDGET_BYTES,
	getCaptionStyle,
	listCaptionStyles,
	listRegisteredCaptionStyles,
	onCaptionStylesChanged,
	registerCaptionStyle,
	unregisterCaptionStyle,
} from "../packages/actioneditor-core/src/text/caption-style-registry";
import * as subtitleEngineModule from "../packages/actioneditor-core/src/text/subtitle-engine";
import { SUBTITLE_STYLE_PRESETS, SubtitleEngine } from "../packages/actioneditor-core/src/text/subtitle-engine";
import { CAPTION_ACTIVE_POP, CAPTION_POP_PEAK, captionPopScale } from "../packages/actioneditor-core/src/text/caption-layout";
import type { Subtitle } from "../packages/actioneditor-core/src/types/timeline";
import * as storeSubtitleHelpers from "../packages/actioneditor-editor/stores/project/subtitle-helpers";
import { readSource } from "./helpers/read-source";

// ─── What each consumer sees ─────────────────────────────────────────────────

/** core subtitle-engine.ts: SUBTITLE_STYLE_PRESETS. */
const OLD_ENGINE = {
	"default": {
		"fontFamily": "Arial",
		"fontSize": 24,
		"color": "#ffffff",
		"backgroundColor": "rgba(0, 0, 0, 0.75)",
		"position": "bottom"
	},
	"classic": {
		"fontFamily": "Arial",
		"fontSize": 24,
		"color": "#ffffff",
		"backgroundColor": "rgba(0, 0, 0, 0.75)",
		"position": "bottom"
	},
	"modern": {
		"fontFamily": "Helvetica Neue",
		"fontSize": 28,
		"color": "#ffffff",
		"backgroundColor": "rgba(0, 0, 0, 0.5)",
		"position": "bottom"
	},
	"cinematic": {
		"fontFamily": "Georgia",
		"fontSize": 26,
		"color": "#f0f0f0",
		"backgroundColor": "transparent",
		"position": "bottom"
	},
	"bold": {
		"fontFamily": "Impact",
		"fontSize": 32,
		"color": "#ffff00",
		"backgroundColor": "rgba(0, 0, 0, 0.8)",
		"position": "bottom"
	},
	"minimal": {
		"fontFamily": "Roboto",
		"fontSize": 22,
		"color": "#ffffff",
		"backgroundColor": "transparent",
		"position": "bottom"
	},
	"topCenter": {
		"fontFamily": "Arial",
		"fontSize": 24,
		"color": "#ffffff",
		"backgroundColor": "rgba(0, 0, 0, 0.75)",
		"position": "top"
	},
	"centered": {
		"fontFamily": "Arial",
		"fontSize": 24,
		"color": "#ffffff",
		"backgroundColor": "rgba(0, 0, 0, 0.75)",
		"position": "center"
	}
};

/**
 * editor CaptionStyleSection.tsx: CAPTION_PRESETS, and lib/caption/subtitle-builder.ts:
 * CAPTION_PRESETS. The two copies were identical when they were dumped.
 */
const OLD_RICH = [
	{
		"id": "default",
		"name": "Default",
		"preview": {
			"bg": "rgba(0,0,0,0.6)",
			"text": "#ffffff",
			"accent": "#efbf04"
		},
		"style": {
			"font": {
				"family": "Open Sans",
				"size": 32,
				"color": "#ffffff",
				"weight": 700
			},
			"active": {
				"font": {
					"color": "#efbf04"
				}
			},
			"animation": {
				"style": "karaoke"
			},
			"display": {
				"wordsPerLine": 4,
				"lines": 2
			},
			"background": {
				"color": "#000000",
				"opacity": 0.6,
				"padding": 8,
				"borderRadius": 6
			},
			"align": {
				"vertical": "bottom"
			}
		}
	},
	{
		"id": "bold-impact",
		"name": "Bold Impact",
		"preview": {
			"bg": "rgba(255,0,0,0.8)",
			"text": "#ffffff",
			"accent": "#ffff00"
		},
		"style": {
			"font": {
				"family": "Anton",
				"size": 48,
				"color": "#ffffff",
				"weight": 400
			},
			"active": {
				"font": {
					"color": "#ffff00",
					"background": "rgba(255,0,0,0.9)",
					"backgroundOpacity": 1
				}
			},
			"animation": {
				"style": "karaoke"
			},
			"display": {
				"wordsPerLine": 3,
				"lines": 1
			},
			"background": {
				"color": "#ff0000",
				"opacity": 0.8,
				"padding": 12,
				"borderRadius": 4
			},
			"stroke": {
				"color": "#000000",
				"width": 2,
				"opacity": 1
			},
			"align": {
				"vertical": "bottom"
			}
		}
	},
	{
		"id": "neon-glow",
		"name": "Neon Glow",
		"preview": {
			"bg": "rgba(0,0,0,0.3)",
			"text": "#00ff88",
			"accent": "#ff00ff"
		},
		"style": {
			"font": {
				"family": "Bebas Neue",
				"size": 42,
				"color": "#00ff88",
				"weight": 400
			},
			"active": {
				"font": {
					"color": "#ff00ff"
				}
			},
			"animation": {
				"style": "highlight"
			},
			"display": {
				"wordsPerLine": 4,
				"lines": 2
			},
			"background": {
				"color": "#000000",
				"opacity": 0.3,
				"padding": 10,
				"borderRadius": 8
			},
			"shadow": {
				"color": "#00ff88",
				"blur": 12,
				"x": 0,
				"y": 0
			},
			"align": {
				"vertical": "bottom"
			}
		}
	},
	{
		"id": "soft-pastel",
		"name": "Soft Pastel",
		"preview": {
			"bg": "rgba(255,228,225,0.85)",
			"text": "#5c4033",
			"accent": "#e91e63"
		},
		"style": {
			"font": {
				"family": "DM Sans",
				"size": 28,
				"color": "#5c4033",
				"weight": 600
			},
			"active": {
				"font": {
					"color": "#e91e63"
				}
			},
			"animation": {
				"style": "karaoke"
			},
			"display": {
				"wordsPerLine": 5,
				"lines": 2
			},
			"background": {
				"color": "#ffe4e1",
				"opacity": 0.85,
				"padding": 14,
				"borderRadius": 16
			},
			"border": {
				"color": "#e91e63",
				"width": 1,
				"radius": 16,
				"opacity": 0.4
			},
			"align": {
				"vertical": "bottom"
			}
		}
	},
	{
		"id": "cinema-black",
		"name": "Cinema",
		"preview": {
			"bg": "rgba(0,0,0,0.9)",
			"text": "#f5f5f5",
			"accent": "#ffc107"
		},
		"style": {
			"font": {
				"family": "DM Serif Display",
				"size": 36,
				"color": "#f5f5f5",
				"weight": 400
			},
			"active": {
				"font": {
					"color": "#ffc107"
				}
			},
			"animation": {
				"style": "fade"
			},
			"display": {
				"wordsPerLine": 6,
				"lines": 2
			},
			"background": {
				"color": "#000000",
				"opacity": 0.9,
				"padding": 16,
				"borderRadius": 2
			},
			"align": {
				"vertical": "bottom"
			}
		}
	},
	{
		"id": "minimal-outline",
		"name": "Outline",
		"preview": {
			"bg": "transparent",
			"text": "#ffffff",
			"accent": "#00bcd4"
		},
		"style": {
			"font": {
				"family": "Montserrat",
				"size": 38,
				"color": "#ffffff",
				"weight": 800
			},
			"active": {
				"font": {
					"color": "#00bcd4"
				}
			},
			"animation": {
				"style": "karaoke"
			},
			"display": {
				"wordsPerLine": 4,
				"lines": 1
			},
			"background": {
				"color": "#000000",
				"opacity": 0
			},
			"stroke": {
				"color": "#000000",
				"width": 3,
				"opacity": 1
			},
			"shadow": {
				"color": "#000000",
				"blur": 8,
				"x": 2,
				"y": 2
			},
			"align": {
				"vertical": "bottom"
			}
		}
	}
];

const OLD_INSPECTOR_DEFAULT = {
	"font": {
		"family": "Open Sans",
		"size": 32,
		"color": "#ffffff",
		"weight": 700
	},
	"active": {
		"font": {
			"color": "#efbf04"
		}
	},
	"animation": {
		"style": "karaoke"
	},
	"display": {
		"wordsPerLine": 4,
		"lines": 2
	},
	"background": {
		"color": "#000000",
		"opacity": 0.6,
		"padding": 8,
		"borderRadius": 6
	},
	"align": {
		"vertical": "bottom"
	}
};
/** The one default, in the basic shape a caption saves in `style`. */
const THE_DEFAULT_SUBTITLE_STYLE = {
	"fontFamily": "Open Sans",
	"fontSize": 32,
	"color": "#ffffff",
	"backgroundColor": "rgba(0, 0, 0, 0.6)",
	"position": "bottom"
};
const OLD_PIPELINE_ANIMATION_STYLES = [
	{
		"value": "karaoke",
		"label": "Karaoke"
	},
	{
		"value": "highlight",
		"label": "Word Highlight"
	},
	{
		"value": "pop",
		"label": "Pop"
	},
	{
		"value": "fade",
		"label": "Fade"
	},
	{
		"value": "slide",
		"label": "Slide"
	},
	{
		"value": "bounce",
		"label": "Bounce"
	},
	{
		"value": "typewriter",
		"label": "Typewriter"
	},
	{
		"value": "none",
		"label": "None"
	}
];
const OLD_NEON_COLORS = {
	"textColor": "#00ff88",
	"highlightColor": "#ff00ff",
	"backgroundColor": "#000000",
	"backgroundOpacity": 0.3,
	"animationStyle": "highlight"
};

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
/** Key order matters to nobody, but the order of the entries does. */
const entries = (record: Record<string, unknown>) => Object.entries(record);

// ─── The table reproduces each old list ──────────────────────────────────────

test("SubtitleEngine's presets are the eight it has always had, in order, value for value", () => {
	assert.deepEqual(entries(SUBTITLE_STYLE_PRESETS), entries(OLD_ENGINE));
	const engine = new SubtitleEngine();
	assert.deepEqual(engine.getStylePresets(), Object.keys(OLD_ENGINE));
	assert.deepEqual(engine.getStylePreset("topCenter"), OLD_ENGINE.topCenter);
	assert.equal(engine.getStylePreset("nope"), undefined);
	assert.equal(engine.getStylePreset("toString"), undefined);
});

test("SubtitleEngine's `default` is its `classic` under another name, not a second copy", () => {
	const rows = builtinCaptionStyles("engine");
	const classic = rows.find((row) => row.key === "classic");
	const byDefault = rows.find((row) => row.key === "default");
	assert.ok(classic && byDefault);
	assert.equal(byDefault.aliasOf, classic.id);
	assert.equal(classic.aliasOf, undefined);
	assert.equal(byDefault.style, classic.style, "the alias holds the row's own style object");
	assert.deepEqual(rows.filter((row) => row.aliasOf).map((row) => row.key), ["default"], "the only alias in the table");
	// Both names work wherever a name is taken, and give the one object.
	assert.equal(SUBTITLE_STYLE_PRESETS.default, SUBTITLE_STYLE_PRESETS.classic);
	assert.equal(getCaptionStyle("engine-default")?.style, getCaptionStyle("engine-classic")?.style);
	const engine = new SubtitleEngine();
	const timeline = { subtitles: [{ id: "a", text: "x", startTime: 0, endTime: 1 }] } as never;
	for (const name of ["default", "classic"]) {
		const applied = engine.applyStylePreset(timeline, name);
		assert.ok("timeline" in applied, name);
		assert.deepEqual(applied.timeline.subtitles[0].style, OLD_ENGINE.classic, name);
	}
	// No two rows of a list are copies of one another any more.
	for (const family of ["look", "engine"] as const) {
		const own = builtinCaptionStyles(family).filter((row) => !row.aliasOf);
		const seen = new Set(own.map((row) => JSON.stringify(row.style)));
		assert.equal(seen.size, own.length, family);
	}
});

test("the store's unread list of presets is gone, and nothing reads it", () => {
	assert.equal("SUBTITLE_PRESETS" in storeSubtitleHelpers, false);
	assert.equal(BUILTIN_CAPTION_STYLES.some((row) => (row.family as string) === "store"), false);
	assert.equal(getCaptionStyle("store-default"), undefined);
	assert.equal(getCaptionStyle("store-elegant"), undefined);
	const presets = read("packages/actioneditor-core/src/text/caption-style-presets.ts");
	assert.ok(!presets.includes("storeSubtitleStylePresets"));
	// The store applies a named style through SubtitleEngine, and the MCP tool through the store.
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(store.includes("subtitleEngine.applyStylePreset("));
	assert.ok(store.includes("subtitleEngine.getStylePresets()"));
	assert.ok(!/\bSUBTITLE_PRESETS\b/.test(store));
	for (const path of ["packages/actioneditor-editor/services/mcp-editor-ops.ts", "lib/mcp/tools/editor.ts"]) {
		assert.ok(!/\bSUBTITLE_PRESETS\b|storeSubtitleStylePresets/.test(readSource(path)), path);
	}
});

// ─── One default ─────────────────────────────────────────────────────────────

test("there is one default for a new caption, and every creation path reads it", () => {
	// The default look, in its two shapes.
	assert.equal(DEFAULT_CAPTION_LOOK, BUILTIN_CAPTION_STYLES[0]);
	assert.equal(DEFAULT_CAPTION_LOOK.id, "default");
	assert.equal(DEFAULT_CAPTION_STYLE, DEFAULT_CAPTION_LOOK.style);
	assert.deepEqual(DEFAULT_CAPTION_STYLE, OLD_INSPECTOR_DEFAULT);
	assert.deepEqual(DEFAULT_SUBTITLE_STYLE, THE_DEFAULT_SUBTITLE_STYLE);
	assert.deepEqual(DEFAULT_SUBTITLE_STYLE, captionStyleToSubtitleStyle(DEFAULT_CAPTION_STYLE));

	// The store's helpers: the same object, not a value of their own (it was Inter 24, no plate).
	assert.equal(storeSubtitleHelpers.DEFAULT_SUBTITLE_STYLE, DEFAULT_SUBTITLE_STYLE);
	assert.deepEqual(storeSubtitleHelpers.parseSRT("1\n00:00:01,000 --> 00:00:02,000\nHi").subtitles[0].style, THE_DEFAULT_SUBTITLE_STYLE);

	// SubtitleEngine: an imported cue and a cue created with no style (it was Arial 24 on 75% black).
	assert.equal("DEFAULT_SUBTITLE_STYLE" in subtitleEngineModule, false, "the engine has no default of its own");
	const engine = new SubtitleEngine();
	const timeline = { subtitles: [] } as never;
	const imported = engine.importSRT(timeline, "1\n00:00:01,000 --> 00:00:02,000\nHi");
	assert.equal(imported.timeline.subtitles[0].style, DEFAULT_SUBTITLE_STYLE);
	const created = engine.addSubtitle(timeline, "Hi", 0, 1);
	assert.ok("subtitle" in created);
	assert.equal(created.subtitle.style, DEFAULT_SUBTITLE_STYLE);
	const styled = engine.addSubtitle(timeline, "Hi", 0, 1, OLD_ENGINE.bold as never);
	assert.ok("subtitle" in styled);
	assert.deepEqual(styled.subtitle.style, OLD_ENGINE.bold, "a style that is given is kept");
	// ...and the preset NAMED default is a style to apply by name, not the default.
	assert.notDeepEqual(SUBTITLE_STYLE_PRESETS.default, DEFAULT_SUBTITLE_STYLE);

	// The pipeline's builder: a cue built with no style of its own (its plate was 70%, with a shadow).
	const words = [
		{ text: "hello", start: 0, end: 0.5 },
		{ text: "world", start: 0.5, end: 1 },
	];
	const bare = buildSubtitle(words, 0);
	assert.deepEqual(bare.captionStyle, DEFAULT_CAPTION_STYLE);
	assert.deepEqual(bare.style, {
		...THE_DEFAULT_SUBTITLE_STYLE,
		highlightColor: "#efbf04",
		wordsPerLine: 4,
		linesToShow: 2,
	});
	assert.equal(bare.animationStyle, "karaoke");
	const [cue] = groupWordsIntoSubtitles(words, 0, "word-by-word");
	assert.deepEqual({ ...cue.captionStyle, display: undefined, animation: undefined }, { ...DEFAULT_CAPTION_STYLE, display: undefined, animation: undefined });
	assert.deepEqual(cue.captionStyle?.animation, { style: "word-by-word" });
	assert.equal(cue.animationStyle, "word-by-word");
	assert.deepEqual(defaultCaptionStyle("fade"), { ...DEFAULT_CAPTION_STYLE, animation: { style: "fade" } });
	assert.equal(defaultCaptionStyle(), DEFAULT_CAPTION_STYLE);

	// The pipeline's settings before anyone changes them are the default look's.
	assert.deepEqual(DEFAULT_SUBTITLE_SETTINGS, {
		enabled: false,
		presetId: "default",
		animationStyle: "karaoke",
		textColor: "#ffffff",
		highlightColor: "#efbf04",
		backgroundColor: "#000000",
		backgroundOpacity: 0.6,
		fontScale: 1.0,
	});
	assert.deepEqual(buildCaptionStyleFromSettings(DEFAULT_SUBTITLE_SETTINGS), {
		...DEFAULT_CAPTION_STYLE,
		align: { vertical: "bottom", horizontal: "center" },
	});

	// No file of the four keeps a default of its own.
	for (const path of [
		"packages/actioneditor-core/src/text/subtitle-engine.ts",
		"packages/actioneditor-editor/stores/project/subtitle-helpers.ts",
		"lib/caption/subtitle-builder.ts",
		"packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx",
	]) {
		assert.ok(!/const DEFAULT_SUBTITLE_STYLE\b[^=]*=\s*\{/.test(read(path)), `${path} declares no default`);
		assert.ok(!/fontFamily: "(Arial|Inter|Open Sans)"/.test(read(path)), `${path} spells out no default font`);
	}
});

test("a caption that already has a style keeps it: the default is only for creation", () => {
	const saved = { fontFamily: "Arial", fontSize: 24, color: "#ffffff", backgroundColor: "rgba(0, 0, 0, 0.75)", position: "bottom" } as const;
	const savedRich = { font: { family: "Inter", size: 20 }, background: { color: "#111111", opacity: 0.7, padding: 10, borderRadius: 8 } };
	const subtitle: Subtitle = { id: "old", text: "saved", startTime: 0, endTime: 2, style: saved, captionStyle: savedRich };
	const engine = new SubtitleEngine();
	const timeline = { subtitles: [subtitle] } as never;
	// Editing its text or its timing leaves both styles as they were saved.
	const edited = engine.updateSubtitle(timeline, "old", { text: "edited" } as never);
	const after = "timeline" in edited ? edited.timeline.subtitles[0] : undefined;
	assert.ok(after);
	assert.equal(after.style, saved);
	assert.equal(after.captionStyle, savedRich);
	// A cue built with a style of its own gets that style, whole.
	const built = buildSubtitle([{ text: "hi", start: 0, end: 1 }], 0, "karaoke", savedRich);
	assert.equal(built.captionStyle, savedRich);
	assert.equal(built.style?.fontFamily, "Inter");
	assert.equal(built.style?.fontSize, 20);
});

test("the pipeline's presets are the old six, in order, value for value", () => {
	assert.deepEqual(CAPTION_PRESETS, OLD_RICH);
	assert.deepEqual(listCaptionPresets(), OLD_RICH);
	assert.deepEqual(PIPELINE_ANIMATION_STYLES, OLD_PIPELINE_ANIMATION_STYLES);
	assert.deepEqual(listPipelineAnimationStyles(), OLD_PIPELINE_ANIMATION_STYLES);
	assert.deepEqual(getColorsFromPreset("neon-glow"), OLD_NEON_COLORS);
	// An unknown preset is still the first one.
	assert.deepEqual(getColorsFromPreset("nope"), getColorsFromPreset("default"));
});

test("the inspector's presets are the old six, in order, value for value", () => {
	// What CaptionStyleSection builds for each swatch button.
	const shown = listCaptionStyles().map((look) => ({
		id: look.id,
		name: look.label,
		preview: captionStylePreview(look),
		style: look.style,
	}));
	assert.deepEqual(shown, OLD_RICH);
	assert.deepEqual(DEFAULT_CAPTION_LOOK.style, OLD_INSPECTOR_DEFAULT);
});

test("no consumer keeps a copy of its own", () => {
	const section = read("packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx");
	assert.ok(!section.includes('"Anton"') || !section.includes("size: 48"), "CaptionStyleSection has no look literal");
	assert.ok(section.includes("listCaptionStyles()"));
	assert.ok(section.includes("listCaptionAnimations()"));
	assert.ok(!read("lib/caption/subtitle-builder.ts").includes("size: 48"));
	assert.ok(!read("packages/actioneditor-core/src/text/subtitle-engine.ts").includes('"Helvetica Neue"'));
	assert.ok(!read("packages/actioneditor-editor/stores/project/subtitle-helpers.ts").includes('"Bebas Neue"'));
	// The pipeline's settings list the registry's looks and animations, not a fixed six.
	const controls = read("packages/actioneditor-editor/editor/SubtitleControls.tsx");
	assert.ok(controls.includes("listCaptionPresets()"));
	assert.ok(controls.includes("listPipelineAnimationStyles()"));
	assert.ok(controls.includes("onCaptionStylesChanged"));
	assert.ok(!/\bCAPTION_PRESETS\b/.test(controls), "SubtitleControls reads no fixed list");
	assert.ok(!/\bPIPELINE_ANIMATION_STYLES\b/.test(controls));
});

test("the table's ids are unique, and built-ins are not namespaced", () => {
	const ids = BUILTIN_CAPTION_STYLES.map((row) => row.id);
	assert.equal(new Set(ids).size, ids.length);
	for (const id of ids) assert.match(id, /^[a-z0-9-]+$/);
	assert.equal(ids.length, 6 + 8);
	assert.deepEqual([...new Set(BUILTIN_CAPTION_STYLES.map((row) => row.family))], ["look", "engine"]);
	assert.equal(getCaptionStyle("engine-topcenter")?.label, "Top Center");
});

test("the SubtitleStyle adapter falls back to the default look's values", () => {
	assert.deepEqual(captionStyleToSubtitleStyle({}), {
		fontFamily: "Open Sans",
		fontSize: 32,
		color: "#ffffff",
		backgroundColor: "transparent",
		position: "bottom",
	});
	assert.equal(captionStyleToSubtitleStyle({ align: { vertical: "middle" } }).position, "center");
	assert.equal(captionStyleToSubtitleStyle({ background: { color: "#f00", opacity: 0.5 } }).backgroundColor, "rgba(255, 0, 0, 0.5)");
});

// ─── The look registry ───────────────────────────────────────────────────────

const PACK_LOOK = {
	id: "acme/sunset",
	label: "Sunset",
	style: {
		font: { family: "Lora", size: 40, color: "#ffe0b2", weight: 700 },
		active: { font: { color: "#ff5722" } },
		animation: { style: "karaoke" },
		background: { color: "#3e2723", opacity: 0.5 },
		align: { vertical: "top" },
	},
};

test("a registered look is listed after the built-ins, and can be taken away", () => {
	let changes = 0;
	const off = onCaptionStylesChanged(() => changes++);
	try {
		registerCaptionStyle(PACK_LOOK);
		assert.equal(changes, 1);
		assert.deepEqual(listCaptionStyles().map((l) => l.id), [...OLD_RICH.map((p) => p.id), "acme/sunset"]);
		assert.deepEqual(listRegisteredCaptionStyles(), [PACK_LOOK]);
		assert.deepEqual(getCaptionStyle("acme/sunset"), PACK_LOOK);
		assert.deepEqual(captionStylePreview(getCaptionStyle("acme/sunset")!), {
			bg: "rgba(62,39,35,0.5)",
			text: "#ffe0b2",
			accent: "#ff5722",
		});

		// The same data again is a no-op, even as another object; other data is refused.
		registerCaptionStyle(structuredClone(PACK_LOOK));
		assert.equal(changes, 1);
		assert.throws(() => registerCaptionStyle({ ...PACK_LOOK, label: "Dusk" }), /already registered/);

		// It reaches the pipeline and the engine by its id, with no code of the pack's.
		assert.deepEqual(listCaptionPresets().at(-1)?.name, "Sunset");
		assert.equal(getColorsFromPreset("acme/sunset").textColor, "#ffe0b2");
		const built = buildCaptionStyleFromSettings({
			enabled: true,
			presetId: "acme/sunset",
			animationStyle: "karaoke",
			textColor: "#ffffff",
			highlightColor: "#efbf04",
			backgroundColor: "#000000",
			backgroundOpacity: 0.6,
		});
		assert.equal(built.font?.family, "Lora");
		const engine = new SubtitleEngine();
		assert.deepEqual(engine.getStylePresets(), [...Object.keys(OLD_ENGINE), "acme/sunset"]);
		assert.deepEqual(engine.getStylePreset("acme/sunset"), {
			fontFamily: "Lora",
			fontSize: 40,
			color: "#ffe0b2",
			backgroundColor: "rgba(62, 39, 35, 0.5)",
			position: "top",
		});
		// The pipeline's fixed list does not grow.
		assert.equal(CAPTION_PRESETS.length, 6);

		assert.equal(unregisterCaptionStyle("acme/sunset"), true);
		assert.equal(changes, 2);
		assert.equal(getCaptionStyle("acme/sunset"), undefined);
		assert.equal(unregisterCaptionStyle("acme/sunset"), false);
		assert.equal(changes, 2);
	} finally {
		off();
		unregisterCaptionStyle("acme/sunset");
	}
	assert.deepEqual(listCaptionStyles().map((l) => l.id), OLD_RICH.map((p) => p.id));
});

test("a look is a copy: changing the caller's object later changes nothing", () => {
	const mine = structuredClone(PACK_LOOK) as { id: string; label: string; style: { font: { size: number } } };
	registerCaptionStyle(mine);
	try {
		mine.style.font.size = 999;
		assert.equal(getCaptionStyle("acme/sunset")?.style.font?.size, 40);
		assert.ok(Object.isFrozen(getCaptionStyle("acme/sunset")?.style.font));
	} finally {
		unregisterCaptionStyle("acme/sunset");
	}
});

test("a look must be namespaced, labelled, small and plain data", () => {
	const style = PACK_LOOK.style;
	assert.throws(() => registerCaptionStyle({ id: "sunset", label: "Sunset", style }), /owner\/name/);
	assert.throws(() => registerCaptionStyle({ id: "default", label: "Mine", style }), /owner\/name/);
	assert.throws(() => registerCaptionStyle({ id: "Acme/Sunset", label: "Sunset", style }), /owner\/name/);
	assert.throws(() => registerCaptionStyle({ id: "acme/x", label: " ", style }), /label/);
	assert.throws(() => registerCaptionStyle({ id: "acme/x", label: "X" } as never), /style/);
	assert.throws(
		() => registerCaptionStyle({ id: "acme/x", label: "X", style: { font: { color: (() => "#fff") as never } } }),
		/plain data: look\.style\.font\.color is a function/,
	);
	assert.throws(
		() => registerCaptionStyle({ id: "acme/x", label: "X", style: { font: new (class Font {})() as never } }),
		/not a plain object/,
	);
	assert.throws(
		() => registerCaptionStyle({ id: "acme/x", label: "X", style: { font: { size: Number.NaN } } }),
		/finite number/,
	);
	assert.throws(
		() => registerCaptionStyle({ id: "acme/x", label: "X", style: { textTransform: "x".repeat(CAPTION_STYLE_BUDGET_BYTES) } }),
		/bytes/,
	);
	assert.equal(listRegisteredCaptionStyles().length, 0);
	// A built-in cannot be taken away.
	assert.equal(unregisterCaptionStyle("default"), false);
	assert.equal(getCaptionStyle("default")?.label, "Default");
});

// ─── The animation registry ──────────────────────────────────────────────────

const SUBTITLE: Subtitle = {
	id: "s1",
	text: "hello big world",
	startTime: 1,
	endTime: 4,
	words: [
		{ text: "hello", startTime: 1, endTime: 2 },
		{ text: "big", startTime: 2, endTime: 3 },
		{ text: "world", startTime: 3, endTime: 4 },
	],
};
const STATIC_FRAME = {
	segments: [{ text: "hello big world", style: "normal", opacity: 1, scale: 1, offsetY: 0 }],
	visible: true,
};
const withStyle = (animationStyle: string): Subtitle => ({ ...SUBTITLE, animationStyle: animationStyle as never });

test("the built-in animations: the six there always were, then pop, fade and slide", () => {
	assert.deepEqual(CAPTION_ANIMATION_STYLES, [
		"none",
		"word-highlight",
		"word-by-word",
		"karaoke",
		"bounce",
		"typewriter",
		"pop",
		"fade",
		"slide",
	]);
	assert.deepEqual(
		listCaptionAnimations().map((a) => [a.id, a.label]),
		[
			["none", "Static"],
			["word-highlight", "Word Highlight"],
			["word-by-word", "Word by Word"],
			["karaoke", "Karaoke"],
			["bounce", "Bounce"],
			["typewriter", "Typewriter"],
			["pop", "Pop"],
			["fade", "Fade"],
			["slide", "Slide"],
		],
	);
	for (const id of CAPTION_ANIMATION_STYLES) assert.equal(getAnimationStyleDisplayName(id), getCaptionAnimation(id)?.label);
});

test("the built-in animations draw what the old switch drew", () => {
	assert.deepEqual(renderAnimatedCaption(SUBTITLE, 2.5), STATIC_FRAME, "no style is static");
	assert.deepEqual(renderAnimatedCaption(withStyle("none"), 2.5), STATIC_FRAME);
	assert.deepEqual(renderAnimatedCaption(withStyle("karaoke"), 0.5), { segments: [], visible: false }, "outside the subtitle");
	assert.deepEqual(renderAnimatedCaption(withStyle("karaoke"), 4.5), { segments: [], visible: false });
	assert.deepEqual(renderAnimatedCaption(withStyle("word-by-word"), 2.5), {
		segments: [{ text: "big", style: "active", opacity: 1, scale: 1, offsetY: 0 }],
		visible: true,
	});
	assert.deepEqual(renderAnimatedCaption(withStyle("karaoke"), 2.5).segments, [
		{ text: "hello", style: "normal", opacity: 1, scale: 1, offsetY: 0, color: undefined },
		{ text: "big", style: "active", opacity: 1, scale: 1.05, offsetY: 0, color: "#ffff00" },
		{ text: "world", style: "normal", opacity: 1, scale: 1, offsetY: 0, color: "rgba(255, 255, 255, 0.5)" },
	]);
	assert.deepEqual(renderAnimatedCaption(withStyle("word-highlight"), 2.5).segments.map((s) => [s.style, s.scale, s.offsetY]), [
		["normal", 1, 0],
		["highlighted", 1.15, -2],
		["normal", 1, 0],
	]);
	assert.deepEqual(renderAnimatedCaption(withStyle("typewriter"), 2.5).segments.map((s) => s.text), ["hello", "big"]);
	assert.deepEqual(renderAnimatedCaption(withStyle("bounce"), 2.5).segments.map((s) => s.style), ["normal", "active", "hidden"]);
});

test("an unknown animation id draws static text, as the old default did", () => {
	for (const id of ["acme/not-loaded", "no-such-style", "toString", "constructor"]) {
		assert.deepEqual(renderAnimatedCaption(withStyle(id), 2.5), STATIC_FRAME, id);
		assert.deepEqual(renderAnimatedCaption(withStyle(id), 9), { segments: [], visible: false }, id);
		assert.equal(getCaptionAnimation(id), undefined, id);
		assert.equal(captionAnimationIdFor(id), undefined, id);
	}
});

// ─── Every look names an animation that is drawn ─────────────────────────────

const moving = (frame: { segments: Array<{ style: string; scale: number; opacity: number; color?: string }> }) =>
	frame.segments.length > 1 || frame.segments.some((s) => s.style !== "normal");

test("a style name is the id of the animation that draws it", () => {
	// The eight names `captionStyle.animation.style` takes (ShotStack's), and the animation each is.
	assert.deepEqual(
		PIPELINE_ANIMATION_STYLES.map((s) => [s.value, captionAnimationIdFor(s.value)]),
		[
			["karaoke", "karaoke"],
			["highlight", "word-highlight"],
			["pop", "pop"],
			["fade", "fade"],
			["slide", "slide"],
			["bounce", "bounce"],
			["typewriter", "typewriter"],
			["none", "none"],
		],
	);
	// Each is drawn as something other than static text, but for "none".
	for (const { value } of PIPELINE_ANIMATION_STYLES) {
		const id = captionAnimationIdFor(value);
		assert.ok(id, value);
		const frame = renderAnimatedCaption(withStyle(id), 2.5);
		assert.equal(moving(frame), value !== "none", value);
		// The name itself is drawn the same way, for a caption written before the names were reconciled.
		assert.deepEqual(renderAnimatedCaption(withStyle(value), 2.5), frame, value);
		assert.equal(getCaptionAnimation(value)?.id, id, value);
		// ...and back: the name a saved captionStyle holds for the id.
		assert.equal(captionAnimationStyleName(id), value);
	}
	assert.equal(captionAnimationStyleName("word-by-word"), "word-by-word");
	assert.equal(captionAnimationStyleName("acme/shout"), "acme/shout");
	assert.equal(captionAnimationIdFor("Highlight"), "word-highlight");
	assert.equal(captionAnimationIdFor(""), undefined);
	assert.equal(captionAnimationIdFor(undefined), undefined);
	// The builder's form of it keeps a name nothing draws, and no name is karaoke.
	assert.equal(captionAnimationId("highlight"), "word-highlight");
	assert.equal(captionAnimationId("acme/not-loaded"), "acme/not-loaded");
	assert.equal(captionAnimationId(undefined), "karaoke");
});

test("every built-in look is animated by a registered animation (Neon Glow and Cinema drew static text)", () => {
	const drawn = listCaptionStyles().map((look) => [look.id, look.style.animation?.style, captionAnimationIdFor(look.style.animation?.style)]);
	assert.deepEqual(drawn, [
		["default", "karaoke", "karaoke"],
		["bold-impact", "karaoke", "karaoke"],
		["neon-glow", "highlight", "word-highlight"],
		["soft-pastel", "karaoke", "karaoke"],
		["cinema-black", "fade", "fade"],
		["minimal-outline", "karaoke", "karaoke"],
	]);
	for (const look of listCaptionStyles()) {
		const id = captionAnimationIdFor(look.style.animation?.style);
		assert.ok(id && id !== "none", look.id);
		const subtitle: Subtitle = { ...SUBTITLE, animationStyle: id as never, captionStyle: look.style };
		assert.ok(moving(renderAnimatedCaption(subtitle, 2.5)), `${look.id} is not static`);
	}
});

test("the caption pipeline writes the animation's id, whatever name its settings hold", () => {
	const words = [
		{ text: "hello", start: 0, end: 1 },
		{ text: "big", start: 1, end: 2 },
		{ text: "world", start: 2, end: 3 },
	];
	for (const preset of CAPTION_PRESETS) {
		// What the pipeline does: the look's colours and animation into the settings, then cues from them.
		const settings = { ...DEFAULT_SUBTITLE_SETTINGS, enabled: true, presetId: preset.id, ...getColorsFromPreset(preset.id) };
		const captionStyle = buildCaptionStyleFromSettings(settings);
		const cues = groupWordsIntoSubtitles(words, 0, settings.animationStyle, captionStyle);
		assert.equal(cues.length, 1, preset.id);
		const cue = cues[0];
		// The ShotStack name stays in the saved style; the id goes where the renderer looks.
		assert.equal(cue.captionStyle?.animation?.style, preset.style.animation?.style, preset.id);
		assert.equal(cue.animationStyle, captionAnimationIdFor(preset.style.animation?.style), preset.id);
		assert.ok(getCaptionAnimation(cue.animationStyle as string), preset.id);
		assert.ok(moving(renderAnimatedCaption(cue, 1.5)), `${preset.id} is animated`);
	}
	// Each name the settings offer, straight through the builder.
	for (const { value } of PIPELINE_ANIMATION_STYLES) {
		assert.equal(buildSubtitle(words, 0, value).animationStyle, captionAnimationIdFor(value), value);
	}
	// An id is kept as it is, and so is a plugin's that is not loaded here.
	assert.equal(buildSubtitle(words, 0, "word-by-word").animationStyle, "word-by-word");
	assert.equal(buildSubtitle(words, 0, "acme/not-loaded").animationStyle, "acme/not-loaded");
});

test("the inspector writes the animation's id when a look is applied or an animation chosen", () => {
	const section = read("packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx");
	// Applying a look, and the first style a bare caption is given.
	assert.ok(section.includes("animationStyle: engineAnimationId(style.animation?.style)"));
	assert.ok(section.includes("animationStyle: engineAnimationId(DEFAULT_CAPTION_STYLE.animation?.style)"));
	assert.ok(!section.includes("(style.animation?.style as typeof subtitle.animationStyle)"), "the look's name is not written as it is");
	// Choosing an animation writes the name into captionStyle and the id into animationStyle, always.
	const choose = section.slice(section.indexOf("const chooseAnimationStyle"), section.indexOf("// ── Custom User Presets"));
	assert.ok(choose.includes("animation: { ...cs.animation, style: captionAnimationStyleName(id) }"));
	assert.ok(choose.includes("animationStyle: id as typeof subtitle.animationStyle"));
	assert.ok(!choose.includes("updateAnimation({ style: v })"), "no path writes only the captionStyle");
	// The select shows what the renderer draws.
	assert.ok(section.includes("value={currentAnimationName}"));
});

// ─── pop, fade, slide ────────────────────────────────────────────────────────

test("pop: every word is shown and the spoken one springs up in the active colour", () => {
	const at = (t: number) => renderAnimatedCaption(withStyle("pop"), t).segments;
	assert.deepEqual(at(2.5).map((s) => [s.text, s.style, s.opacity]), [
		["hello", "normal", 1],
		["big", "active", 1],
		["world", "normal", 1],
	]);
	assert.equal(at(2)[1].scale, 1, "starts at its own size");
	assert.ok(at(2.1)[1].scale > 1.15, "overshoots");
	assert.ok(at(2.1)[1].scale <= CAPTION_POP_PEAK + 1e-9, "by no more than the layout leaves room for");
	assert.ok(Math.abs(at(2.5)[1].scale - CAPTION_ACTIVE_POP) < 1e-9, "settles at the active size");
	for (let t = 2; t < 3; t += 0.01) assert.ok(at(t)[1].scale <= CAPTION_POP_PEAK + 1e-9, String(t));
	assert.equal(captionPopScale("pop"), CAPTION_POP_PEAK);
	assert.equal(at(2.5)[0].scale, 1);
	assert.deepEqual(renderAnimatedCaption({ ...withStyle("pop"), words: undefined }, 2.5), STATIC_FRAME);
});

test("fade: a word is not there until it is spoken, then fades in and stays", () => {
	const at = (t: number) => renderAnimatedCaption(withStyle("fade"), t).segments;
	assert.deepEqual(at(2.1).map((s) => [s.text, s.style]), [
		["hello", "normal"],
		["big", "active"],
		["world", "hidden"],
	]);
	assert.deepEqual(at(2).map((s) => s.opacity), [1, 0, 0]);
	assert.ok(Math.abs(at(2.125)[1].opacity - 0.5) < 1e-9, "half way in after an eighth of a second");
	assert.deepEqual(at(2.5).map((s) => s.opacity), [1, 1, 0]);
	assert.deepEqual(at(3.9).map((s) => s.opacity), [1, 1, 1]);
	for (const s of at(2.1)) assert.deepEqual([s.scale, s.offsetY, s.offsetX], [1, 0, undefined]);
	assert.deepEqual(renderAnimatedCaption({ ...withStyle("fade"), words: [] }, 2.5), STATIC_FRAME);
});

test("slide: a word travels into place from half a font size away, the way its direction says", () => {
	const slide = (direction?: string, size?: number): Subtitle => ({
		...withStyle("slide"),
		captionStyle: { font: { size }, animation: { style: "slide", ...(direction ? { direction } : {}) } },
	});
	const word = (s: Subtitle, t: number) => renderAnimatedCaption(s, t).segments[1];
	// Up is the default: it starts below (a positive y) and rises.
	assert.deepEqual([word(slide(), 2).offsetY, word(slide(), 2).offsetX, word(slide(), 2).opacity], [12, undefined, 0]);
	assert.deepEqual(word(slide("up", 40), 2).offsetY, 20);
	assert.deepEqual(word(slide("down", 40), 2).offsetY, -20);
	assert.deepEqual([word(slide("left", 40), 2).offsetX, word(slide("left", 40), 2).offsetY], [20, 0]);
	assert.deepEqual([word(slide("right", 40), 2).offsetX, word(slide("right", 40), 2).offsetY], [-20, 0]);
	// It eases out, and is home and opaque after a quarter of a second.
	const mid = word(slide("up", 40), 2.125);
	assert.ok(mid.offsetY > 0 && mid.offsetY < 10 && mid.opacity > 0.5 && mid.opacity < 1);
	assert.deepEqual([word(slide("up", 40), 2.25).offsetY, word(slide("up", 40), 2.25).opacity, word(slide("up", 40), 2.25).style], [0, 1, "active"]);
	assert.deepEqual(renderAnimatedCaption(slide("left", 40), 2.5).segments.map((s) => s.style), ["normal", "active", "hidden"]);
	// The basic style's size counts when there is no rich one.
	assert.equal(word({ ...withStyle("slide"), style: { ...THE_DEFAULT_SUBTITLE_STYLE, position: "bottom" } }, 2).offsetY, 16);
});

test("a registered animation is drawn, listed, and can be taken away", () => {
	const shout: CaptionAnimation = {
		id: "acme/shout",
		label: "Shout",
		render: (subtitle, time) => ({
			segments: [{ text: subtitle.text.toUpperCase(), style: "active", opacity: 1, scale: 1 + (time - subtitle.startTime), offsetY: 0 }],
			visible: true,
		}),
	};
	let changes = 0;
	const off = onCaptionAnimationsChanged(() => changes++);
	try {
		registerCaptionAnimation(shout);
		registerCaptionAnimation(shout);
		assert.equal(changes, 1, "the same object again is a no-op");
		assert.throws(() => registerCaptionAnimation({ ...shout }), /already registered/);
		assert.equal(listCaptionAnimations().at(-1), shout);
		assert.equal(getAnimationStyleDisplayName("acme/shout" as never), "Shout");
		assert.deepEqual(renderAnimatedCaption(withStyle("acme/shout"), 2), {
			segments: [{ text: "HELLO BIG WORLD", style: "active", opacity: 1, scale: 2, offsetY: 0 }],
			visible: true,
		});
		// Its render is not asked about a time outside the subtitle.
		assert.deepEqual(renderAnimatedCaption(withStyle("acme/shout"), 0), { segments: [], visible: false });
		// The fixed list of built-ins does not grow.
		assert.equal(CAPTION_ANIMATION_STYLES.length, 9);
		// The pipeline's settings offer it, after the built-in names.
		assert.deepEqual(listPipelineAnimationStyles().at(-1), { value: "acme/shout", label: "Shout" });
		assert.equal(listPipelineAnimationStyles().length, PIPELINE_ANIMATION_STYLES.length + 1);
		assert.equal(buildSubtitle([{ text: "hi", start: 0, end: 1 }], 0, "acme/shout").animationStyle, "acme/shout");

		assert.equal(unregisterCaptionAnimation("acme/shout"), true);
		assert.equal(changes, 2);
		assert.deepEqual(renderAnimatedCaption(withStyle("acme/shout"), 2), STATIC_FRAME);
	} finally {
		off();
		unregisterCaptionAnimation("acme/shout");
	}
});

test("an animation must be namespaced, and a built-in cannot be replaced or removed", () => {
	const render = () => ({ segments: [], visible: false });
	assert.throws(() => registerCaptionAnimation({ id: "shout", label: "Shout", render }), /owner\/name/);
	assert.throws(() => registerCaptionAnimation({ id: "karaoke", label: "Mine", render }), /owner\/name/);
	assert.throws(() => registerCaptionAnimation({ id: "acme/x", label: "", render }), /label/);
	assert.throws(() => registerCaptionAnimation({ id: "acme/x", label: "X", render: "no" as never }), /render function/);
	// The export draws a registered animation from its frames, as the preview does: it brings no drawing of its own.
	assert.throws(() => registerCaptionAnimation({ id: "acme/x", label: "X", render, draw: () => {} }), /may not bring a draw function/);
	for (const name of ["highlight", "pop", "fade", "slide"]) {
		assert.throws(() => registerCaptionAnimation({ id: name, label: "Mine", render }), /owner\/name/, name);
	}
	assert.equal(unregisterCaptionAnimation("karaoke"), false);
	assert.equal(getCaptionAnimation("karaoke")?.label, "Karaoke");
	assert.equal(listCaptionAnimations().length, 9);
});
