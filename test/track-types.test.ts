/**
 * The track-type table (packages/actioneditor-core/src/types/track-types.ts)
 * against what each function it replaced answered before, type by type. The
 * expected values below were copied from the switches and lists as they stood
 * before the table (2026-12-15); a change here is a change in behaviour.
 *
 * Run: tsx test/track-types.test.ts
 */
import assert from "node:assert/strict";
import {
	MCP_ADDABLE_TRACK_TYPE_IDS,
	TRACK_TYPE_IDS,
	TRACK_TYPES,
	isTrackTypeId,
	trackTypeDef,
} from "../packages/actioneditor-core/src/types/track-types";
import {
	compareTrackPaintOrder,
	contentRowInsertIndex,
	isImageTrackType,
	isPictureTrackType,
} from "../packages/actioneditor-core/src/types/timeline";
import {
	ActionValidator,
	INVALID_TRACK_TYPE_MESSAGE,
} from "../packages/actioneditor-core/src/actions/action-validator";
import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { NON_MEDIA_TRACK_TYPES, trackCanHoldMedia, whatTrackHolds } from "../lib/media/drop-plan";
import { editorTools } from "../lib/mcp/tools/editor";
import {
	ADD_TRACK_MENU,
	TRACK_TYPE_UI,
	getClipStyle,
	getTrackInfo,
} from "../packages/actioneditor-editor/editor/timeline/utils";
import { Box, Boxes, Captions, Film, Image, Layers, Palette, Shapes, Type, User, Volume2 } from "lucide-react";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
	await fn();
	passed++;
	console.log(`ok - ${name}`);
}

const ALL = [
	"video",
	"audio",
	"image",
	"text",
	"graphics",
	"captions",
	"presenter",
	"scene3d",
	"object3d",
	"background",
] as const;
const UNKNOWN = "hologram";

await check("the ids are the ten of the old Track.type union, in its order", () => {
	assert.deepEqual([...TRACK_TYPE_IDS], [...ALL]);
	assert.deepEqual(
		TRACK_TYPES.map((d) => d.id),
		[...ALL],
	);
	for (const id of ALL) {
		assert.equal(isTrackTypeId(id), true);
		assert.equal(trackTypeDef(id).id, id);
	}
	assert.equal(isTrackTypeId(UNKNOWN), false);
	assert.equal(isTrackTypeId(undefined), false);
	assert.equal(isTrackTypeId("toString"), false);
	assert.equal(trackTypeDef(UNKNOWN), undefined);
	assert.equal(trackTypeDef("constructor"), undefined);
});

await check("isImageTrackType: image and background", () => {
	const was = new Set(["image", "background"]);
	for (const id of ALL) assert.equal(isImageTrackType(id), was.has(id), id);
});

await check("isPictureTrackType: video, image, presenter, scene3d", () => {
	const was = new Set(["video", "image", "presenter", "scene3d"]);
	for (const id of ALL) assert.equal(isPictureTrackType(id), was.has(id), id);
	assert.equal(isPictureTrackType(UNKNOWN), false);
});

await check("compareTrackPaintOrder: back to front by index, a background first", () => {
	for (const a of [...ALL, UNKNOWN]) {
		for (const b of [...ALL, UNKNOWN]) {
			for (const [ai, bi] of [
				[0, 1],
				[1, 0],
				[2, 2],
			]) {
				const aBack = a === "background" ? 1 : 0;
				const bBack = b === "background" ? 1 : 0;
				const was = aBack !== bBack ? bBack - aBack : bi - ai;
				assert.equal(
					compareTrackPaintOrder({ type: a, index: ai }, { type: b, index: bi }),
					was,
					`${a}@${ai} vs ${b}@${bi}`,
				);
			}
		}
	}
});

await check("contentRowInsertIndex", () => {
	const noPictures = [{ type: "text" }, { type: "audio" }, { type: "background" }];
	const pictures = [{ type: "text" }, { type: "graphics" }, { type: "video" }, { type: "image" }, { type: "audio" }];
	// [with no picture row, with the frontmost picture row at 2]
	const was: Record<string, [number | undefined, number | undefined]> = {
		video: [undefined, 2],
		audio: [undefined, undefined],
		image: [undefined, 2],
		text: [0, 0],
		graphics: [0, 0],
		captions: [undefined, undefined],
		presenter: [undefined, 2],
		scene3d: [undefined, 2],
		object3d: [0, 0],
		background: [undefined, undefined],
		[UNKNOWN]: [0, 0],
	};
	for (const [id, [none, some]] of Object.entries(was)) {
		assert.equal(contentRowInsertIndex(noPictures, id), none, `${id}, no picture row`);
		assert.equal(contentRowInsertIndex(pictures, id), some, `${id}, picture row at 2`);
	}
});

await check("track/add validation: the same ten, the same message", () => {
	assert.equal(
		INVALID_TRACK_TYPE_MESSAGE,
		"Track type must be 'video', 'audio', 'image', 'text', 'graphics', 'captions', 'presenter', 'scene3d', 'object3d', or 'background'",
	);
	const project = {
		timeline: { tracks: [], subtitles: [], duration: 0, markers: [] },
		mediaLibrary: { items: [] },
	} as never;
	const validator = new ActionValidator();
	const validate = (trackType: string) =>
		validator.validate(
			{ type: "track/add", id: "a", timestamp: 0, params: { trackType } } as never,
			project,
		);
	for (const id of ALL) {
		const result = validate(id);
		assert.equal(
			result.errors.some((e) => e.path === "params.trackType"),
			false,
			id,
		);
	}
	for (const bad of [UNKNOWN, "", "Video", "toString"]) {
		const errors = validate(bad).errors.filter((e) => e.path === "params.trackType");
		assert.equal(errors.length, 1, bad);
		assert.equal(errors[0].code, "INVALID_PARAMS");
		assert.equal(errors[0].message, INVALID_TRACK_TYPE_MESSAGE);
	}
});

await check("a new row's name (action-executor trackNames)", () => {
	const was: Record<string, string> = {
		video: "Video",
		audio: "Audio",
		image: "Image",
		text: "Text",
		graphics: "Graphics",
		captions: "Captions",
		presenter: "Presenter",
		scene3d: "3D Scene",
		object3d: "3D Object",
		background: "Background",
	};
	for (const id of ALL) {
		assert.equal(trackTypeDef(id).defaultName, was[id], id);
		// Only the backdrop was named without a number.
		assert.equal(trackTypeDef(id).singleton, id === "background", id);
	}
});

await check("track/add through the executor names the rows as before", async () => {
	const executor = new ActionExecutor();
	let project = {
		id: "p",
		name: "p",
		createdAt: 0,
		modifiedAt: 0,
		settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 48000, channels: 2 },
		timeline: { tracks: [], subtitles: [], duration: 0, markers: [] },
		mediaLibrary: { items: [] },
	} as never;
	const names: string[] = [];
	for (const trackType of ["video", "video", "scene3d", "background"]) {
		const result = await executor.execute(
			{ type: "track/add", id: `a-${names.length}`, timestamp: 0, params: { trackType } } as never,
			project,
		);
		assert.equal(result.success, true, trackType);
		project = ((result as { project?: never }).project ?? project) as never;
		const timeline = (project as { timeline: { tracks: { name: string }[] } }).timeline;
		names.push(timeline.tracks[timeline.tracks.length - 1].name);
	}
	assert.deepEqual(names, ["Video 1", "Video 2", "3D Scene 1", "Background"]);
});

await check("NON_MEDIA_TRACK_TYPES: the same five, in the same order", () => {
	assert.deepEqual([...NON_MEDIA_TRACK_TYPES], ["text", "graphics", "captions", "scene3d", "object3d"]);
});

await check("trackCanHoldMedia", () => {
	const kinds = ["video", "audio", "image"] as const;
	for (const id of [...ALL, UNKNOWN]) {
		for (const kind of kinds) {
			for (const hasSound of [true, false]) {
				const was =
					id === "video"
						? kind === "video"
						: id === "image"
							? kind === "image"
							: id === "audio"
								? kind === "audio" || (kind === "video" && hasSound)
								: false;
				assert.equal(trackCanHoldMedia(id, { kind, hasSound }), was, `${id} ${kind} ${hasSound}`);
			}
		}
	}
});

await check("whatTrackHolds", () => {
	const was: Record<string, string> = {
		text: "titles",
		graphics: "shapes, SVGs and stickers",
		captions: "captions",
		scene3d: "3D",
		object3d: "3D",
		presenter: "presenters",
		background: "the backdrop",
		video: "video",
		image: "stills",
		audio: "sound",
		[UNKNOWN]: "hologram clips",
	};
	for (const [id, noun] of Object.entries(was)) assert.equal(whatTrackHolds(id), noun, id);
});

await check("editor_add_track's schema is byte-identical", () => {
	assert.deepEqual(
		[...MCP_ADDABLE_TRACK_TYPE_IDS],
		["video", "audio", "image", "text", "graphics", "captions", "presenter", "background"],
	);
	const tool = editorTools.find((t) => t.name === "editor_add_track");
	assert.ok(tool);
	// As it was emitted before the table. (The registry adds sessionId beside it.)
	const schema = tool.inputSchema as { properties: Record<string, unknown>; required: string[] };
	assert.equal(
		JSON.stringify(schema.properties.type),
		'{"type":"string","enum":["video","audio","image","text","graphics","captions","presenter","background"]}',
	);
	assert.deepEqual(schema.required, ["type"]);
});

await check("getTrackInfo", () => {
	const was: Record<string, [string, unknown, string, string, string]> = {
		video: ["V3", Film, "bg-primary", "text-primary", "bg-primary/20"],
		audio: ["A3", Volume2, "bg-accent-9", "text-accent-11", "bg-accent-9/20"],
		image: ["I3", Image, "bg-purple-9", "text-purple-11", "bg-purple-9/20"],
		text: ["T3", Type, "bg-amber-9", "text-amber-11", "bg-amber-9/20"],
		graphics: ["G3", Shapes, "bg-green-9", "text-green-11", "bg-green-9/20"],
		captions: ["CC3", Captions, "bg-amber-9", "text-amber-11", "bg-amber-9/20"],
		presenter: ["P3", User, "bg-fuchsia-9", "text-fuchsia-11", "bg-fuchsia-9/20"],
		scene3d: ["3D3", Box, "bg-cyan-9", "text-cyan-11", "bg-cyan-9/20"],
		object3d: ["O3", Boxes, "bg-teal-9", "text-teal-11", "bg-teal-9/20"],
		background: ["BG", Palette, "bg-indigo-9", "text-indigo-11", "bg-indigo-9/20"],
		[UNKNOWN]: ["?3", Layers, "bg-gray-8", "text-gray-11", "bg-gray-8/20"],
	};
	for (const [id, [label, icon, color, textColor, bgLight]] of Object.entries(was)) {
		assert.deepEqual(getTrackInfo({ type: id } as never, 2), { label, icon, color, textColor, bgLight }, id);
	}
});

await check("getClipStyle", () => {
	const tinted = (hue: string) => ({
		bg: `bg-${hue}-9/10`,
		border: `border-${hue}-8/30`,
		text: `text-${hue}-12 dark:text-${hue}-11`,
		selectedText: `text-${hue}-12 dark:text-${hue}-11`,
	});
	const grey = {
		bg: "bg-gray-8/10",
		border: "border-gray-8/30",
		text: "text-text-secondary",
		selectedText: "text-text-primary",
	};
	const was: Record<string, unknown> = {
		video: { bg: "bg-primary/10", border: "border-primary/30", text: "text-gray-12", selectedText: "text-gray-12" },
		audio: {
			bg: "bg-accent-9/10",
			border: "border-accent-8/30",
			text: "text-text-secondary",
			selectedText: "text-accent-11",
		},
		image: tinted("purple"),
		// Titles and graphics had no case: they took the default.
		text: grey,
		graphics: grey,
		captions: tinted("amber"),
		presenter: tinted("fuchsia"),
		scene3d: tinted("cyan"),
		object3d: tinted("teal"),
		background: tinted("indigo"),
		[UNKNOWN]: grey,
	};
	for (const [id, style] of Object.entries(was)) assert.deepEqual(getClipStyle(id), style, id);
});

await check("the Add Track menu: the same items, order, separators, icons' colours and positions", () => {
	assert.deepEqual(
		ADD_TRACK_MENU.map((group) => group.map((def) => def.id)),
		[["video", "audio"], ["image", "text", "graphics"], ["captions", "presenter"], ["scene3d", "object3d"], ["background"]],
	);
	const iconClass: Record<string, string> = {
		video: "text-green-11",
		audio: "text-accent-11",
		image: "text-purple-11",
		text: "text-yellow-11",
		graphics: "text-pink-11",
		captions: "text-amber-11",
		presenter: "text-cyan-11",
		scene3d: "text-cyan-11",
		object3d: "text-teal-11",
		background: "text-indigo-11",
	};
	// The menu added video, image, text, graphics and presenter rows at index
	// 0 and audio and captions rows at the bottom (no position); the 3D and
	// backdrop items call their own actions.
	const position: Record<string, 0 | undefined> = {
		video: 0,
		audio: undefined,
		image: 0,
		text: 0,
		graphics: 0,
		captions: undefined,
		presenter: 0,
	};
	for (const id of ALL) {
		assert.equal(TRACK_TYPE_UI[id].menu.iconClass, iconClass[id], id);
		assert.equal(trackTypeDef(id).labelKey, `trackTypes.${id}`);
		if (id in position) assert.equal(trackTypeDef(id).stacks ? 0 : undefined, position[id], id);
	}
});

console.log(`\n${passed} checks passed`);
