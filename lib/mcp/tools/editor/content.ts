/**
 * editor_* tools that put things on the timeline: media, text, SVG, Lottie, plugin clips.
 * Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import { type ToolDef } from "../../types";
import {
	TEXT_ANIMATION_NAMES,
	TEXT_RUNS_SCHEMA,
	browserResult,
	builtInOrRegistered,
} from "./shared";

export const editorContentTools: ToolDef[] = [
	{
		name: "editor_add_media",
		description:
			'Upload/add an image, video, or audio file (by URL) to the current project. Fetches the URL in the browser, imports it, and places a clip on a matching track. For kind:"video" it REUSES an existing video track when possible (avoids duplicate empty video tracks) and HARD-FAILS if the clip is not on a video track after add (host/generate can wipe the store — retry when idle). REQUIRED follow-up: editor_state and confirm hasFootage before save (videoClipCount>=1 for video, imageClipCount>=1 for an image/slideshow build). The src MUST be publicly reachable AND CORS-accessible; a platform page (YouTube/Vimeo/Loom/TikTok…), a Drive or Dropbox folder, and anything that answers with HTML are all rejected with instructions instead of imported as a clip that renders black. Drive/Dropbox share links are rewritten to direct-download form automatically. Visual media accepts position/scale/opacity/fit; video accepts trimStart; audio ignores visual fields. An audio-only .mp4 is kind:"audio" even where a listing says video. Positions x/y are 0..1. MANY AT ONCE: pass items[] instead of src (one call, one undo step, one track per kind; a failed item is listed in failed[] and the rest are added). fadeIn/fadeOut fade the picture and, for audio/video, the sound. If you hold the bytes of a file, upload them with source_upload_url first. Returns { clipId, trackId, mediaId, kind, start, duration, videoClipCount, imageClipCount, onVideoTrack, box (canvas px from top-left) }; with items also { added[], failed[] } where clipId/trackId are those of the last clip.',
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["image", "video", "audio"] },
				src: { type: "string", description: "Public URL of the file to add." },
				start: {
					type: "number",
					description: "Timeline start (s).",
					default: 0,
				},
				duration: {
					type: "number",
					description: "Duration (s). Default: a video or audio file's own length from trimStart; 5 for an image. Never past the file's end.",
				},
				x: { type: "number", description: "Center X 0..1 (visual only)." },
				y: { type: "number", description: "Center Y 0..1 (visual only)." },
				scale: {
					type: "number",
					description:
						"Size multiplier 0..1 of the canvas-fitted size; result.box gives px.",
				},
				opacity: { type: "number", description: "0..1 (visual only)." },
				fit: {
					type: "string",
					enum: ["cover", "contain"],
					description: "Fit mode (visual only).",
				},
				trimStart: {
					type: "number",
					description: "Video source in-point (s).",
				},
				trackId: {
					type: "string",
					description: "Target track (optional; auto-created otherwise).",
				},
				fadeIn: {
					type: "number",
					minimum: 0,
					description:
						"Fade-in seconds: picture for image/video, sound for audio/video.",
				},
				fadeOut: {
					type: "number",
					minimum: 0,
					description: "Fade-out seconds, same rules.",
				},
				items: {
					type: "array",
					maxItems: 60,
					description:
						"Add many in one call. Each item takes the fields above; omitted ones use the top-level values, and an item without start follows the previous one of its kind.",
					items: {
						type: "object",
						properties: {
							src: { type: "string" },
							kind: { type: "string", enum: ["image", "video", "audio"] },
							start: { type: "number" },
							duration: { type: "number" },
							trimStart: { type: "number" },
							fadeIn: { type: "number" },
							fadeOut: { type: "number" },
							trackId: { type: "string" },
						},
						required: ["src"],
					},
				},
				provider: {
					type: "string",
					description:
						"Provider (HighLevel, SharedStorage) of a source uploaded in parts; with sourceFileId only the part covering trimStart is fetched.",
				},
				sourceFileId: {
					type: "string",
					description:
						"Provider file id of the source, paired with provider to look up its parts manifest.",
				},
				parts: {
					type: "array",
					items: { type: "object", additionalProperties: true },
					description:
						"A parts manifest already in hand, used instead of looking one up.",
				},
				totalDurationSec: {
					type: "number",
					description: "Duration across all parts, alongside `parts`.",
				},
			},
			required: ["kind"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				trackId: { type: "string" },
				mediaId: { type: "string" },
				kind: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
			},
			required: ["clipId", "trackId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_text",
		description:
			"Add an editable text clip to a text track (auto-created unless trackId given). Position/scale are NORMALIZED 0..1 (0.5 = center). Optionally apply an entrance animation preset (a built-in, or a text animation a plugin registered in that editor by its owner/name id; an unknown one is refused). `runs` styles some words differently from the rest (colour, weight, italic, font, size, underline, strike, highlight), e.g. one word in the brand colour. Returns { clipId, trackId, start, duration }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				x: { type: "number", description: "Center X 0..1." },
				y: { type: "number", description: "Center Y 0..1." },
				scale: { type: "number", description: "0..1.", default: 0.8 },
				opacity: { type: "number" },
				fontFamily: { type: "string" },
				fontSize: {
					type: "number",
					description: "px (default ~7% of min dimension).",
				},
				color: { type: "string" },
				fontWeight: { type: "number" },
				textAlign: { type: "string", enum: ["left", "center", "right"] },
				backgroundColor: { type: "string" },
				maxWidth: { type: "number", description: "Wrap width in px." },
				runs: TEXT_RUNS_SCHEMA,
				animation: builtInOrRegistered(TEXT_ANIMATION_NAMES, {
					description:
						"Entrance preset: a built-in, or the owner/name id of a text animation a plugin registered in that editor.",
				}),
				animationInDuration: { type: "number" },
				animationOut: {
					type: "boolean",
					description: "Also animate out at the end.",
				},
				animationOutDuration: { type: "number" },
				trackId: { type: "string" },
			},
			required: ["text"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
			},
			required: ["clipId", "trackId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_svg",
		description:
			"Add an SVG (raw markup) to a graphics track (auto-created unless trackId given), fit to a fraction of the canvas. Great for logos, shapes, icons, gradient plates, and WHITEBOARD line-art. Position x/y are 0..1; scale is the fraction of canvas WIDTH the SVG spans (aspect preserved). Persists as a re-editable graphics clip. WHITEBOARD EXPLAINER: pass animation:'draw' for a progressive stroke-reveal (best with stroke-only line-art), and whiteboardHand ('hand'|'marker'|'pen'|'pencil') to add a hand/pen that follows the drawing frontier and fades out when done — animationDuration sets how long the draw takes. Returns { clipId, trackId, start, duration, animation, whiteboardHand }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				svg: {
					type: "string",
					description: "SVG markup including an <svg …> root.",
				},
				start: { type: "number" },
				duration: { type: "number" },
				x: { type: "number", description: "Center X 0..1." },
				y: { type: "number", description: "Center Y 0..1." },
				scale: {
					type: "number",
					description: "Fraction of canvas width 0..1.",
					default: 0.5,
				},
				trackId: { type: "string" },
				animation: {
					type: "string",
					description:
						"Entry animation. Use 'draw' for a whiteboard stroke-reveal; also none, fade, scale, rotate, bounce, pop, elastic, slide-left/right/up/down, wipe-left/right/up/down, reveal-center/edges, flip-horizontal/vertical, or the owner/name id of an SVG animation preset from a preset pack or plugin (it brings its own duration and easing). An unknown name is refused. Default 'fade' (or 'draw' when whiteboardHand is set).",
				},
				animationDuration: {
					type: "number",
					description:
						"Seconds the entry animation runs; for 'draw', how long the sketching takes (4 for draw, else 0.5).",
				},
				whiteboardHand: {
					type: "string",
					enum: [
						"hand",
						"marker",
						"pen",
						"pencil",
						"none",
						"realistic-hand",
						"realistic-hand-light",
						"realistic-hand-tan",
						"realistic-hand-brown",
						"realistic-hand-dark",
						"cartoon-hand",
					],
					description:
						"Hand/pen overlay that follows the stroke frontier; implies animation:'draw'. 'none' or omit for no hand.",
				},
			},
			required: ["svg"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				animation: { type: "string" },
				whiteboardHand: { type: ["string", "null"] },
			},
			required: ["clipId", "trackId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_lottie",
		description:
			"Add a LOTTIE (Bodymovin) animation to a graphics track, auto-created unless trackId is given — the animated counterpart to editor_add_svg, for the sort of looping motion graphic you find on LottieFiles: badges, ticks, loaders, confetti, animated icons. Pass a `url` to a .json, a `mediaId` for one already imported, or the Bodymovin document itself as `json`. Placement matches editor_add_svg: x/y are 0..1 of the canvas and scale is the fraction of the canvas it spans; this is 2D placement, nothing to do with the metres used by 3D scenes. Duration defaults to the animation's own length (op/fr), so it plays once at its authored pace rather than freezing on a held frame; loop (default true) repeats it for a longer clip and playbackRate speeds it up or slows it down. There is no bake: every frame is a seek, so the preview and the exported MP4 are the same picture. ops: add (default), update (pass clipId), remove, list. Returns { clipId, trackId, start, duration, loop }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "remove", "list"],
					default: "add",
				},
				clipId: { type: "string", description: "Required for update/remove." },
				url: {
					type: "string",
					description: "A remote .json Lottie document, fetched and cached.",
				},
				mediaId: {
					type: "string",
					description:
						"Media library id of an imported Lottie. Preferred over url: the JSON is saved with the project.",
				},
				json: {
					type: ["string", "object"],
					description:
						"The Bodymovin document inline, as an object or a JSON string. Use for a small generated animation; prefer mediaId for anything a user supplied.",
				},
				start: { type: "number", description: "Timeline seconds.", default: 0 },
				duration: {
					type: "number",
					description:
						"Seconds. Defaults to the animation's own length; longer than that either loops or holds the last frame depending on loop.",
				},
				x: { type: "number", description: "Centre X, 0..1 of the canvas." },
				y: { type: "number", description: "Centre Y, 0..1 of the canvas." },
				scale: {
					type: "number",
					description: "Fraction of the canvas it spans, 0..1.",
					default: 1,
				},
				opacity: { type: "number", description: "0..1." },
				loop: {
					type: "boolean",
					description:
						"Repeat for the clip's duration. False holds the final frame once the animation has played through.",
					default: true,
				},
				playbackRate: {
					type: "number",
					description: "1 is the authored speed; 2 is twice as fast.",
				},
				trackId: { type: "string" },
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				loop: { type: "boolean" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_plugin_clip",
		description:
			"Clips of an installed clip kind, such as a countdown timer (builtin/countdown). op kinds lists each kind with its settings (fields), defaults and default size. op add places one on a free graphics row; op update changes a clip's settings (data, merged into what it has), timing or placement. A setting the kind does not accept is left out and listed in ignored; a value it clamps or rejects is listed in corrected. Move, trim and delete these clips with the usual clip tools; editor_get_clip reads one. Returns { clipId, kind, trackId, start, duration, data, transform, corrected?, ignored? }, or { kinds } for op kinds.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["kinds", "add", "update"], default: "kinds" },
				kind: { type: "string", description: "For add: a kind id from op kinds, e.g. builtin/countdown." },
				clipId: { type: "string", description: "Required for update." },
				data: { type: "object", description: "Settings by field key, as op kinds lists them." },
				start: { type: "number", description: "Timeline seconds.", default: 0 },
				duration: { type: "number", description: "Seconds. Defaults to the kind's own length." },
				x: { type: "number", description: "Centre X, 0..1 of the canvas." },
				y: { type: "number", description: "Centre Y, 0..1 of the canvas." },
				scale: {
					type: ["number", "object"],
					description: "Share of the canvas the box spans: one number, or { x, y }. Defaults to the kind's own size.",
				},
				opacity: { type: "number", description: "0..1." },
				trackId: { type: "string" },
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				kind: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				kinds: { type: "array" },
			},
			additionalProperties: true,
		}),
	},
];
