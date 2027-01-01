/**
 * editor_* tools for shapes, caption files, markers, project settings and history. Joined into
 * editorTools by lib/mcp/tools/editor.ts.
 */
import type { ToolDef } from "../../types";
import { orientationProp, ratioProp, resolutionProp } from "../video-format";
import { browserResult } from "./shared";

export const editorProjectTools: ToolDef[] = [
	{
		name: "editor_add_shape",
		description:
			"Add a vector shape or an emoji to the timeline, or restyle a shape you already added. Shapes are rectangle, circle, ellipse, triangle, arrow, line, polygon and star, styled with fill, stroke, strokeWidth and cornerRadius. `size` is a multiple of the shape's base square, which is 15% of the smaller canvas dimension — so size 1 is a modest badge, size 4 fills most of a 1080x1920 frame. Position with x/y as 0..1 canvas fractions here, or later with editor_set_props. Pass `emoji` instead of `shape` for an emoji sticker; it is rasterised and added as a vector so it survives a save (native sticker clips do not). Both render in the preview and in the exported video. For anything more elaborate than these primitives use editor_add_svg with your own markup. Returns { ok, op, clipId, trackId, shape, start, duration, size }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "restyle"],
					description: "\"restyle\" needs clipId.",
					default: "add",
				},
				clipId: {
					type: "string",
					description: "restyle: the shape to change.",
				},
				shape: {
					type: "string",
					enum: [
						"rectangle",
						"circle",
						"ellipse",
						"triangle",
						"arrow",
						"line",
						"polygon",
						"star",
					],
				},
				emoji: {
					type: "string",
					description:
						'An emoji character to add instead of a shape, e.g. "🎉". Sized by `scale` (fraction of canvas width) rather than `size`.',
				},
				start: { type: "number", description: "Seconds.", default: 0 },
				duration: { type: "number", description: "Seconds.", default: 5 },
				trackId: {
					type: "string",
					description: "Defaults to a new graphics track at the front.",
				},
				x: { type: "number", description: "Centre X, 0..1.", default: 0.5 },
				y: { type: "number", description: "Centre Y, 0..1.", default: 0.5 },
				size: {
					type: "number",
					description:
						"Multiple of the base square (15% of the smaller canvas side).",
					default: 1,
				},
				sizeX: { type: "number", description: "Override width only." },
				sizeY: { type: "number", description: "Override height only." },
				scale: {
					type: "number",
					description: "Emoji only: fraction of canvas width.",
					default: 0.15,
				},
				rotation: { type: "number", description: "Degrees." },
				opacity: { type: "number", description: "0..1." },
				fill: { type: "string", description: "CSS colour, e.g. #3b82f6, or none for an outline only." },
				stroke: { type: "string", description: "Outline colour." },
				strokeWidth: { type: "number", description: "Outline width in px." },
				cornerRadius: {
					type: "number",
					description: "px, rectangles only.",
				},
				animation: {
					type: "string",
					description: "Emoji only: entry animation, e.g. fade, draw.",
				},
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				shape: { type: "string" },
				emoji: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				size: { type: "number" },
				style: { type: "object", additionalProperties: true },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_captions_io",
		description:
			"Read, write and edit the caption track as SRT. `export` returns the SRT text for the whole project, which is what to use when the user asks for a transcript or a subtitle file. `import` replaces every cue from SRT text — one undo step, and it creates a captions track if there isn't one. `list` returns the cues with their ids and times so you can address them. `update` edits one cue's wording, timing or styling; `updateGroup` applies the same change to every cue in the same caption block, which is what you want for restyling a whole caption rather than one chunk. `remove` drops one cue, `clear` drops them all. `retime` takes the captions along after clips were moved, trimmed, copied or played at another speed. `stylePreset` restyles every cue at once — call `listStylePresets` for the available names. To CREATE captions from scratch use editor_add_captions (you supply the words) or editor_captions_from_audio (transcribes a clip). Returns { ok, op, ... }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"import",
						"export",
						"list",
						"update",
						"updateGroup",
						"retime",
						"remove",
						"clear",
						"stylePreset",
						"listStylePresets",
					],
				},
				srt: { type: "string", description: "import: the SRT file's text." },
				subtitleId: {
					type: "string",
					description: "update/updateGroup/remove: the cue to act on. updateGroup without it: every caption.",
				},
				text: { type: "string", description: "update: replacement wording." },
				startTime: { type: "number", description: "update: seconds." },
				endTime: { type: "number", description: "update: seconds." },
				parts: {
					type: "array",
					description:
						"retime: where each stretch of the video is heard now. The captions of from–to go to start–end, their words in proportion; without start and end they go away. What is in no part stays.",
					items: {
						type: "object",
						properties: { from: { type: "number" }, to: { type: "number" }, start: { type: "number" }, end: { type: "number" } },
						required: ["from", "to"],
						additionalProperties: false,
					},
				},
				fontFamily: { type: "string" },
				fontSize: { type: "number", description: "px." },
				color: { type: "string" },
				backgroundColor: {
					type: ["string", "null"],
					description: "null removes the box behind the caption.",
				},
				fontWeight: { type: ["number", "string"] },
				outlineColor: { type: "string" },
				outlineWidth: { type: "number", description: "px." },
				scale: { type: "number", description: "Times the size it has: 1.5 is bigger by half." },
				position: { type: "string", enum: ["top", "center", "bottom"] },
				y: { type: "number", description: "Its middle, from 0 at the top of the frame to 1." },
				preset: {
					type: "string",
					description:
						"stylePreset: a name from listStylePresets. Applies to every cue.",
				},
				words: { type: "boolean", description: "list: each cue's word timings too." },
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				srt: { type: "string" },
				cueCount: { type: "number" },
				cues: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				presets: { type: "array", items: { type: "string" } },
				subtitleId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
				cleared: { type: "number" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_marker",
		description:
			"Put labelled markers on the timeline, and read them back. Markers are how you record structure — a chapter, a beat you want to cut on, the moment a claim is made — so you can describe the edit to the user by name and place later edits against real times. They are saved with the project and shown on the timeline ruler. After editor_auto_edit { op: 'analyzeBeats' }, `list` also returns what the beat pass found: beats { bpm, confidence, times[], downbeats[] }, in timeline seconds. Returns { ok, op, markerId, ... } or { ok, op, markers[], beats? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "remove", "list"],
					description: "add needs time; update and remove need markerId.",
					default: "add",
				},
				markerId: { type: "string", description: "update/remove." },
				time: { type: "number", description: "Seconds on the timeline." },
				label: { type: "string", description: "Marker text.", default: "Marker" },
				color: { type: "string", description: "CSS colour." },
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				markerId: { type: "string" },
				time: { type: "number" },
				label: { type: "string" },
				color: { type: "string" },
				markers: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				markerCount: { type: "number" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_project",
		description:
			"Project-level settings and in-project media housekeeping, one op per call. updateSettings changes the canvas by ratio/orientation/resolution (same vocabulary as video_format_resolve) or exact width/height, plus fps; resizing rescales text and graphics, so settle the ratio before detailed layout. bindMergeField binds a text or media clip to a {{ KEY }} with `key`, not mergeKey; use the same key on every ratio template. setTiming sets length (source on a bound footage slot) and anchor. listMedia / renameMedia / replaceMedia / deleteMedia manage this project's library (deleteMedia refuses while clips use the item unless force). Returns { ok, op, ... }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"updateSettings",
						"rename",
						"bindMergeField",
						"setTiming",
						"listMedia",
						"deleteMedia",
						"renameMedia",
						"replaceMedia",
					],
				},
				ratio: {
					...ratioProp,
					description: `updateSettings: ${ratioProp.description} Keeps the current resolution.`,
				},
				orientation: {
					...orientationProp,
					description: `updateSettings: ${orientationProp.description}`,
				},
				// Not a spread: resolutionProp's default ("4k") is editor_begin's, and
				// updateSettings keeps the current resolution when this is omitted.
				resolution: {
					type: resolutionProp.type,
					enum: resolutionProp.enum,
					description:
						"updateSettings: short-side tier. Alone, it rescales the canvas keeping the current shape; omitted, the current resolution stays.",
				},
				width: {
					type: "number",
					description: "updateSettings: exact canvas px (with height).",
				},
				height: { type: "number", description: "updateSettings: canvas px." },
				fps: { type: "number", description: "updateSettings: 1..120." },
				sampleRate: { type: "number", description: "updateSettings: Hz." },
				name: {
					type: "string",
					description:
						"rename: the project's new name. renameMedia: the item's.",
				},
				clipId: {
					type: "string",
					description:
						"bindMergeField / setTiming: the clip to bind or retiming.",
				},
				key: {
					type: "string",
					description:
						"bindMergeField: the merge key, e.g. CLIP_SRC or HEADLINE. The argument name is `key` (`mergeKey` is accepted as an alias). Upper-cased, spaces to _, other characters stripped.",
				},
				length: {
					type: "string",
					enum: ["fixed", "source", "fill"],
					description:
						"setTiming: `fixed` = authored duration; `source` = as long as the row's footage (a bound video slot); `fill` = the whole resolved video.",
					default: "fixed",
				},
				anchor: {
					type: "string",
					enum: ["start", "end", "after"],
					description:
						"setTiming: `start` = composition head; `end` = fromEndSec before the tail (a CTA); `after` = after afterClipId's source-length clip.",
					default: "start",
				},
				fromEndSec: {
					type: "number",
					description:
						"setTiming: when anchor is `end`, how many seconds before the composition ends this clip starts.",
				},
				afterClipId: {
					type: "string",
					description:
						"setTiming: when anchor is `after`, the source-length clip this one follows.",
				},
				mediaId: {
					type: "string",
					description:
						"deleteMedia/renameMedia/replaceMedia: the library item.",
				},
				url: {
					type: "string",
					description: "replaceMedia: a URL to fetch the replacement from.",
				},
				force: {
					type: "boolean",
					description:
						"deleteMedia: delete even though clips still reference the item, leaving them pointing at missing media.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				settings: { type: "object", additionalProperties: true },
				name: { type: "string" },
				clipId: { type: "string" },
				key: { type: "string" },
				mediaId: { type: "string" },
				media: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				orphanedClips: { type: "array", items: { type: "string" } },
				affectedClips: { type: "array", items: { type: "string" } },
				bytes: { type: "number" },
				timing: { type: "object", additionalProperties: true },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_history",
		description:
			'Undo, redo, and read the edit history. `list` is the one to reach for when something looks wrong or the user asks what changed: it returns every edit in the order it was made, newest last, with a timestamp, a description, whether it is still applied, and which one is the current position — your edits and the user\'s alike, since both are recorded the same way. `undo`/`redo` take a `steps` count of history entries, where a grouped edit ("Cut silence" across forty clips) counts as one. `snapshot` names the current point so you can come back to it after trying something; `restore` goes back to a snapshotId, or to an `index` from `list`. Restoring is a walk of undos or redos, so anything past the target is not lost — it stays redoable until the next edit replaces it. Prefer this over rebuilding an edit by hand: undo puts back exactly what was there. Returns { ok, op, canUndo, canRedo, currentIndex, entries[] | snapshots[] | stepsApplied }.',
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"list",
						"undo",
						"redo",
						"snapshot",
						"listSnapshots",
						"restore",
					],
				},
				steps: {
					type: "number",
					description:
						"undo/redo: how many history entries to walk, 1..200. Stops early when the stack runs out (check stepsApplied).",
					default: 1,
				},
				limit: {
					type: "number",
					description:
						"list: how many of the most recent entries to return, 1..200.",
					default: 50,
				},
				name: {
					type: "string",
					description: "snapshot: what to call this point.",
				},
				snapshotId: {
					type: "string",
					description: "restore: from listSnapshots.",
				},
				index: {
					type: "number",
					description:
						"restore: a position from list. The edit at that index stays applied; everything after it is undone.",
				},
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				canUndo: { type: "boolean" },
				canRedo: { type: "boolean" },
				undoCount: { type: "number" },
				redoCount: { type: "number" },
				currentIndex: { type: "number" },
				entryCount: { type: "number" },
				truncated: { type: "boolean" },
				entries: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				snapshots: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				snapshotId: { type: "string" },
				stepsApplied: { type: "number" },
				stepsRequested: { type: "number" },
				applied: { type: "array", items: { type: "string" } },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
];
