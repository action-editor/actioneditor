/**
 * lib/mcp/tools/editor.ts — BROWSER-runtime MCP tools for stateful, one-op-at-a-
 * time template authoring.
 *
 * These drive the live editor `useProjectStore` in a connected browser tab. The
 * store is a singleton, so state PERSISTS across these calls while the tab stays
 * open: begin a project, add tracks/media/text/svg/captions, tune each clip via
 * the Inspector-equivalent property tools, render a preview image to verify at
 * any point, then save a re-editable template. No server handler — the MCP route
 * relays each call to the browser (handlers in mcp-relay-handlers.ts).
 *
 * Tool names MUST match the handler keys registered in the browser relay client.
 */

import {
	type JsonSchemaNode,
	McpToolError,
	NEXT_STEP_SCHEMA,
	RUNNING_JOB_SCHEMA,
	type ToolDef,
} from "../types";
import { MCP_ADDABLE_TRACK_TYPE_IDS } from "@/packages/actioneditor-core/src/types/track-types";
import { ACCOUNT_INPUT_ARG, ACCOUNT_MODEL_ARG, ACCOUNT_PROVIDER_IDS } from "../account-provider";
import { preferContainerProp } from "./prefer-container";
import {
	orientationProp,
	platformProp,
	ratioProp,
	resolutionProp,
} from "./video-format";

/**
 * Wrap an editor tool's result schema so it also accepts the relay's
 * running-job handle (slow ops like editor_add_presenter
 * may hand off to polling). Poll mcp_job_status with the jobId when returned.
 */
/**
 * Testing affordance, deliberately narrow, and offered on `editor_begin` only:
 * the rest of the session follows whichever device claimed the first call. Text
 * shared with the other tools that take it — see tools/prefer-container.ts.
 */
const preferContainer = preferContainerProp(
	"Later editor_* calls and exports follow whichever device claims this call.",
);

/**
 * Op names for the AI recipe tools, kept next to the schema so the enum a client
 * sees and the switch the browser runs cannot drift apart.
 */
const AI_SCENE_OP_NAMES = [
	"get",
	"create",
	"set",
	"add_hop",
	"remove_hop",
	"reorder_hops",
	"import",
	"composeStill",
	"generate",
	"regenerate",
	"delete",
] as const;

const AI_IMAGE_OP_NAMES = [
	"get",
	"create",
	"set",
	"generate",
	"delete",
] as const;

function browserResult(resultSchema: JsonSchemaNode): JsonSchemaNode {
	// Strict MCP clients (e.g. Cursor) reject a tools/list entry whose
	// outputSchema has no object root, so keep an explicit `type: "object"`
	// alongside the anyOf. Both branches are objects, so this doesn't change
	// server-side ajv validation semantics.
	return { type: "object", anyOf: [resultSchema, RUNNING_JOB_SCHEMA] };
}


/**
 * An argument that names an entry of one of the editor's registries: a
 * built-in name, or the `owner/name` id of one a plugin or a preset pack
 * registered in the editor the call runs in. This server cannot know which
 * those are, so the second branch checks only the id's shape (the registries'
 * own rule) and the page refuses an id it has not loaded
 * (packages/actioneditor-editor/services/mcp-registered-ids.ts).
 * lib/mcp/validate-args.ts repairs a near miss toward the names and leaves a
 * well-formed id alone.
 *
 * Not on the seam yet: each list of built-in names passed here is written out,
 * keep in step with its registry's built-ins; test/mcp-registered-ids.test.ts
 * compares them.
 */
function builtInOrRegistered(
	builtIns: readonly string[],
	rest: { description: string; default?: string },
): JsonSchemaNode {
	return {
		type: "string",
		anyOf: [
			{ enum: [...builtIns] },
			{
				pattern: "^[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$",
				maxLength: 80,
			},
		],
		...rest,
	};
}

/** The built-in text animations (TextAnimationPreset in packages/actioneditor-core/src/text/types.ts). */
const TEXT_ANIMATION_NAMES = [
	"none",
	"typewriter",
	"fade",
	"slide-left",
	"slide-right",
	"slide-up",
	"slide-down",
	"scale",
	"blur",
	"bounce",
	"rotate",
	"wave",
	"shake",
	"pop",
	"glitch",
	"split",
	"flip",
	"word-by-word",
	"rainbow",
] as const;

/**
 * The built-in caption animations (BUILTIN_CAPTION_ANIMATIONS in
 * packages/actioneditor-core/src/text/caption-animation-renderer.ts), and
 * "highlight", which the editor reads as word-highlight.
 */
const CAPTION_ANIMATION_NAMES = [
	"none",
	"word-highlight",
	"word-by-word",
	"karaoke",
	"bounce",
	"typewriter",
	"pop",
	"fade",
	"slide",
	"highlight",
] as const;

/** Words of a title in a style of their own: editor_add_text and editor_set_text. */
const TEXT_RUNS_SCHEMA = {
	type: "array",
	description:
		'Words styled differently from the rest of the text. Each entry names its words by `match` (exact text; the first time it appears, or `occurrence`: n or "all") or by `start`/`end` (character offsets, end exclusive), plus at least one style. Later entries win where they overlap. Example: [{ match: "free", color: "#ff5a1f", bold: true }].',
	items: {
		type: "object",
		properties: {
			match: { type: "string", description: "The exact words to style." },
			occurrence: {
				type: ["integer", "string"],
				description: 'Which appearance of `match`: 1 (default), 2, … or "all".',
			},
			start: { type: "integer", description: "Offset of the first character." },
			end: { type: "integer", description: "Offset after the last character." },
			color: { type: "string", description: "CSS colour." },
			fontWeight: { type: ["number", "string"], description: '100..900, or "normal"/"bold".' },
			bold: { type: "boolean" },
			italic: { type: "boolean" },
			fontFamily: { type: "string", description: "Another font family (any Google font)." },
			fontSize: { type: "number", description: "px; a line holding bigger words grows taller." },
			underline: { type: "boolean" },
			strike: { type: "boolean", description: "Line through the words." },
			highlight: { type: "string", description: "Colour of a box behind the words." },
		},
	},
} as const;

export const editorTools: ToolDef[] = [
	{
		name: "editor_begin",
		description:
			"Start a FRESH editor project (empty canvas, optional solid background) in the connected browser; later editor_* calls build on it until editor_save_template. First pipeline_list and ask which pipeline it belongs to, then pass pipelineId, or the save is unfiled and invisible in the app. The canvas size is fixed here: settle ratio, orientation and resolution first (video_format_resolve turns a platform into pixels). Runs in a signed-in browser tab; with none that can, on a cloud editor (paid plans; openedOnNote says so) or refused with the reason. preferContainer / instanceId force a box. Instant when an editor page is up; starting one takes up to a minute or two and returns { status: \"running\", jobId }. Returns { ok, name, width, height, canvas: { ratio, width, height, resolution }, format, pipelineId?, sessionId }; tell the user the canvas before drawing. Read action-editor://skills/template-authoring",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Project/template name." },
				ratio: ratioProp,
				orientation: orientationProp,
				resolution: resolutionProp,
				platform: platformProp,
				width: {
					type: "number",
					description:
						"Exact canvas width px. Only with height; overrides ratio + resolution, and errors if it contradicts either.",
				},
				height: { type: "number", description: "Exact canvas height px." },
				background: {
					type: "string",
					description: "Optional solid background hex, e.g. #101010.",
				},
				preferContainer,
				instanceId: {
					type: "string",
					description:
						"GPU box from worker_status / worker_use; pins this editor session to it (implies preferContainer). Do not pass it to Comfy tools.",
				},
				pipelineId: {
					type: "string",
					description:
						"Destination pipeline (ask the user; pipeline_list). Lets editor_save_template attach a group even on a headless worker. Pairs with templateGroupId.",
				},
				templateGroupId: {
					type: "string",
					description:
						"Video group whose wrap this session edits. Copies the slot when the same template id is still assigned on another group.",
				},
			},
			required: ["name"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				name: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				format: { type: "object", additionalProperties: true },
				pipelineId: { type: "string" },
				sessionId: {
					type: "string",
					description:
						"The editor session this canvas belongs to. Pass it on later editor_* calls when more than one template is open.",
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_open",
		description:
			"Load a SAVED template into the connected browser editor — the counterpart to editor_begin. Fetches the template, converts ShotStack-shaped edit JSON to OpenReel, and hydrates media. Does NOT create a new project. Same tab-session rules as editor_begin: subsequent editor_* calls pin to this tab; preferContainer / instanceId occupy a Clore box. After this, call editor_state to confirm existing clips, then edit and editor_save_template with the same templateId to overwrite (clone builtins first with template_clone). Requires templateId and an open signed-in tab. Returns { ok, templateId, name, width, height, canvas: { ratio, width, height, resolution }, pipelineId?, sessionId }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				templateId: {
					type: "string",
					description:
						"Saved template id from template_list / editor_save_template.",
				},
				preferContainer,
				instanceId: {
					type: "string",
					description:
						"GPU box from worker_status / worker_use. Pins this session to that Clore (or Salad) instance. Implies preferContainer: true.",
				},
				pipelineId: {
					type: "string",
					description:
						"Pipeline that owns templateGroupId, and the destination Save will attach to if you later overwrite. Defaults to the connected Generate tab's pipeline.",
				},
				templateGroupId: {
					type: "string",
					description:
						"Video group whose wrap to open. Copies the slot when that template id is still shared with another group.",
				},
			},
			required: ["templateId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				templateId: { type: "string" },
				name: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				sessionId: {
					type: "string",
					description:
						"The editor session this template belongs to. Pass it on later editor_* calls when more than one template is open.",
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "templateId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_import_pptx",
		description:
			"Turn a PowerPoint deck (.pptx) into a NEW saved template: each slide a scene, every text box, picture, shape, table cell, video and background its own clip named as the deck names it (\"Title 1\", \"Group 2 / Picture 3\"). Runs in the browser editor; a guest's template stays on their device. Does not replace the project open in the editor: open the result with editor_open, then animate by clipId. narrateNotes speaks each slide's speaker notes and lengthens its scene to fit. Read action-editor://skills/template-authoring#powerpoint. Returns { ok, templateId, name, width, height, duration, scenes[{ slide, start, length, items[{ clipId, kind, name }], notes?, narrationSeconds? }], report{ notes[], fontsReplaced[], hiddenSkipped, filesStored, narrated? }, nextStep }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				localFileId: {
					type: "string",
					description: "A deck on This computer (the Local source file id).",
				},
				url: {
					type: "string",
					description: "A Sources file's url, or any address the browser can download the .pptx from.",
				},
				fileId: { type: "string", description: "A Sources file id (with provider)." },
				provider: { type: "string", description: "The Sources provider of fileId, e.g. \"Local\"." },
				sourceId: { type: "string", description: "The source the file was listed under, when there is more than one." },
				name: { type: "string", description: "The template's name. Default: the deck's file name." },
				pipelineId: { type: "string", description: "Pipeline to open the template on afterwards (passed to editor_open)." },
				slides: {
					type: "object",
					description: "1-based slide range, inclusive. Default: every slide.",
					properties: { from: { type: "integer", minimum: 1 }, to: { type: "integer", minimum: 1 } },
				},
				includeHidden: { type: "boolean", description: "Bring in hidden slides too.", default: false },
				size: {
					type: "string",
					enum: ["deck", "landscape", "vertical", "square"],
					description: "deck follows the slide shape (16:9 → 1920×1080, 4:3 → 1440×1080); the others are 1920×1080, 1080×1920, 1080×1080 with the slide fitted inside.",
					default: "deck",
				},
				slideSeconds: {
					type: "number",
					description: "Seconds per slide (1–120). A slide with its own auto-advance keeps it.",
					default: 5,
				},
				narrateNotes: {
					type: "boolean",
					description: "Speak each slide's speaker notes as a voiceover (Kokoro) on a Narration track; a scene grows to its speech. No captions: add them after with editor_captions_from_audio.",
					default: false,
				},
				voiceId: { type: "string", description: "Kokoro voice for narrateNotes; see ai_list_voices.", default: "af_heart" },
				speed: { type: "number", description: "Speech rate 0.5–2 for narrateNotes.", default: 1 },
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				templateId: { type: "string" },
				name: { type: "string" },
				scenes: { type: "array" },
				report: { type: "object" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "templateId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_state",
		description:
			"Inspect the CURRENT in-browser editor project: name, dimensions, timeline duration, and every track with its clips (id, type, start, duration, and when set mergeKey + timing policy); tracks[].index 0 is the front (top row), and a background track is drawn behind everything whatever its index. ALWAYS call this after editor_add_media and before editor_save_template / generate — confirm hasFootage:true, which means visual media is on the timeline: videoClipCount>=1 for a video build, or imageClipCount>=1 for an image/slideshow build (both are valid finished projects). No visual clips at all, or warnings, means footage was never placed or was wiped; do NOT treat preview text-on-black as success. Returns { name, templateId?, savedVersion?, unsavedEdits, unsavedNote?, width, height, duration, tracks[], textClips[], subtitleCount, videoClipCount, imageClipCount, mediaItemCount, hasFootage, warnings? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				name: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				duration: { type: "number" },
				tracks: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				textClips: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				subtitleCount: { type: "number" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_get_clip",
		description:
			'Read the full Inspector-level detail of a single clip in the CURRENT in-browser project by clipId: start/duration, the clip\'s timing *policy* (`timing.length` / `timing.anchor` — source/fill/end, not just the authored seconds), mergeKey (the {{ KEY }} it is bound to, or null), transform (media exposes both pixel and normalized 0..1 position), scale, rotation, opacity, anchor, fit, blendMode/blendOpacity, 3D rotate/perspective, emphasis animation, keyframes, and per-kind fields (text style + animation + runs: the words in a style of their own as { words, start, end, ...style }, the shape editor_set_text runs take; svg geometry, media sourceUrl). Pass `field` to return just one value via dot/bracket path (e.g. "style.fontSize", "timing.length", "mergeKey", "transform.positionNorm.x") → { field, found, value }. For a DIFFERENT saved template, use template_get with its `path` argument instead.',
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				field: {
					type: "string",
					description:
						"Optional dot/bracket path to return a single field value.",
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			description:
				"Full clip detail, or when `field` is passed a single { field, found, value } lookup.",
			properties: {
				field: { type: "string" },
				found: { type: "boolean" },
				value: {},
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_track",
		description:
			"Add an empty track of a given type to the current project. Most add_* tools auto-create the right track, so use this only when you want an extra/explicit track (e.g. a second captions or image track). Index 0 is the front (the timeline's top row); higher indexes sit behind it. Like the add_* tools, a new track goes to index 0 unless you pass `position`. `background` is the exception: a single full-canvas backdrop drawn behind every other layer whatever its index; `position` is ignored, and asking for a second one returns the existing track. Returns { trackId, type }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				type: {
					type: "string",
					// Every track type but the 3D ones (TRACK_TYPES, mcpAddable).
					enum: [...MCP_ADDABLE_TRACK_TYPE_IDS],
				},
				position: {
					type: "number",
					description:
						"Insert index: 0 = front (default), higher = further back. Ignored for `background`, which is always drawn behind everything.",
					default: 0,
				},
			},
			required: ["type"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				trackId: { type: "string" },
				type: { type: "string" },
			},
			required: ["trackId"],
			additionalProperties: true,
		}),
	},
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
	{
		name: "editor_add_captions",
		description:
			"Add karaoke/rich captions to a captions track (auto-created; set newTrack:true to force a new one). Provide either explicit word timings (words:[{text,start,end}] in seconds) for precise sync, OR plain text (+start,duration) to auto-distribute words evenly. Full styling: font, size, color, background, position (top/center/bottom), wordsPerLine, lines, animationStyle. fontSize is canvas pixels — omit it to default to ~4.4% of the shorter canvas side (≈48px at 1080p, ≈96px at 4K); do not hardcode a small size on high-res projects. Returns { trackId, count, wordCount, fontSizeCorrected? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				words: {
					type: "array",
					description: "Word timings [{ text, start, end }] in seconds.",
					items: {
						type: "object",
						properties: {
							text: { type: "string" },
							start: { type: "number" },
							end: { type: "number" },
						},
						required: ["text", "start", "end"],
					},
				},
				text: {
					type: "string",
					description:
						"Plain caption text (auto-distributed if words omitted).",
				},
				start: {
					type: "number",
					description: "Start (s) when using text.",
					default: 0,
				},
				duration: {
					type: "number",
					description: "Duration (s) when using text.",
					default: 5,
				},
				position: { type: "string", enum: ["top", "center", "bottom"] },
				fontFamily: { type: "string" },
				fontSize: {
					type: "number",
					description:
						"Caption size in canvas pixels. Omit for the resolution-aware default (~48 at 1080p, ~96 at 4K); under 4% of the short side is replaced by it (result.fontSizeCorrected).",
				},
				color: { type: "string" },
				backgroundColor: { type: "string" },
				wordsPerLine: { type: "number" },
				lines: { type: "number" },
				wordsPerChunk: {
					type: "number",
					description: "Max words per caption block.",
					default: 8,
				},
				maxChunkDuration: {
					type: "number",
					description: "Max seconds per block.",
					default: 5,
				},
				animationStyle: builtInOrRegistered(CAPTION_ANIMATION_NAMES, {
					description:
						"Caption animation: a built-in, or the owner/name id of one a plugin registered in that editor (an unknown one is refused).",
					default: "word-highlight",
				}),
				language: {
					type: "string",
					description: "ISO 639-1 code for the cues; default spoken.",
				},
				newTrack: {
					type: "boolean",
					description: "Force a new captions track.",
				},
				trackId: { type: "string" },
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				trackId: { type: "string" },
				count: { type: "number" },
				wordCount: { type: "number" },
			},
			required: ["trackId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_captions_from_audio",
		description:
			"BEST-EFFORT speech-to-text: transcribe an existing audio/video clip with the in-browser Whisper model and add word-timed captions on a new captions track. Requires the STT model to load (may download on first use) and can be slow/unreliable — prefer editor_add_captions with explicit word timings when you already have them. Returns { trackId, count, wordCount, fontSizeCorrected? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: {
					type: "string",
					description: "An audio or video clip id to transcribe.",
				},
				language: {
					type: "string",
					description: "ISO 639-1 code for the captions; default spoken.",
				},
				fontSize: {
					type: "number",
					description:
						"Caption size in canvas pixels. Omit for the resolution-aware default (~48 at 1080p, ~96 at 4K); under 4% of the short side is replaced by it (result.fontSizeCorrected).",
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				trackId: { type: "string" },
				count: { type: "number" },
				wordCount: { type: "number" },
			},
			required: ["trackId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_props",
		description:
			"Set Inspector properties on a clip in one call (all optional): pipPreset layout (position + scale together), transform (x, y, scale/scaleX/scaleY, rotation, opacity, anchorX/anchorY, fit), align {h, v}, blendMode/blendOpacity, 3D rotateX/Y/Z + perspective, and emphasis/Ken-Burns. x/y are 0..1 canvas fractions (0.5 = center) for every clip kind. For SVG/graphics `scale` is a FRACTION OF CANVAS WIDTH (same number as editor_add_svg); for text/media it is the raw multiplier (1 = natural size). `perspective` is the camera distance in pixels and does nothing without rotateX/Y. Returns { clipId, applied[] }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				// The built-ins are PIP_PRESET_IDS in
				// packages/actioneditor-core/src/video/pip-presets.ts.
				pipPreset: builtInOrRegistered(
					[
						"top-left",
						"top-right",
						"bottom-left",
						"bottom-right",
						"split-left",
						"split-right",
						"split-top",
						"split-bottom",
						"center-small",
						"center-medium",
						"fullscreen",
					],
					{
						description:
							"A named picture-in-picture layout, setting position and scale together. Corners are a 30% inset; splits fill half the canvas. Or the owner/name id of a layout a preset pack or plugin registered in that editor. x/y/scale/scaleX/scaleY override it.",
					},
				),
				x: { type: "number", description: "Center X 0..1." },
				y: { type: "number", description: "Center Y 0..1." },
				scale: { type: "number" },
				scaleX: { type: "number" },
				scaleY: { type: "number" },
				rotation: { type: "number", description: "Degrees." },
				opacity: { type: "number" },
				anchorX: { type: "number" },
				anchorY: { type: "number" },
				fit: { type: "string", enum: ["cover", "contain"] },
				align: {
					type: "object",
					properties: {
						h: { type: "string", enum: ["left", "center", "right"] },
						v: { type: "string", enum: ["top", "middle", "bottom"] },
					},
				},
				blendMode: {
					type: "string",
					description:
						"normal, multiply, screen, overlay, darken, lighten, color-dodge, color-burn, hard-light, soft-light, difference, exclusion, …",
				},
				blendOpacity: { type: "number" },
				rotateX: { type: "number" },
				rotateY: { type: "number" },
				rotateZ: { type: "number" },
				perspective: { type: "number" },
				emphasis: {
					type: "string",
					description:
						"none, pulse, shake, bounce, float, spin, flash, heartbeat, swing, wobble, jello, rubber-band, tada, vibrate, …",
				},
				emphasisSpeed: { type: "number" },
				emphasisIntensity: { type: "number" },
				emphasisLoop: { type: "boolean" },
				zoomScale: {
					type: "number",
					description: "For zoom/Ken-Burns emphasis.",
				},
				focusX: { type: "number", description: "Focus point X 0..1." },
				focusY: { type: "number", description: "Focus point Y 0..1." },
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_transition",
		description:
			"Apply Entry/Exit transitions to a clip, or a cross-clip transition over a cut. Entry/exit: text clips use text-animation presets (fade, slide-*, scale, pop, typewriter, …, or the owner/name id of one a plugin registered in that editor); media (video/image) clips use keyframe transitions: fade, slide-left/right/up/down, zoom-in, zoom-out (directional slides travel fully off-screen; entry and exit may differ; duration sets the length, default 0.8s, max half the clip); SVG graphics use native presets: fade, slide-left/right/up/down, scale (zoom-in/out map to scale), rotate, bounce, pop, wipe-left/right/up/down, reveal-center/edges, elastic, flip-horizontal/vertical, or the owner/name id of an SVG animation preset from a preset pack or plugin. A name that is none of these is refused. Provide entry and/or exit. CROSS-CLIP: pass nextClipId (the adjacent media clip that follows clipId on the same track) plus type: crossfade|dipToBlack|dipToWhite|wipe|slide|zoom|push (or the owner/name id of a transition a plugin registered in that editor; an id it has not loaded is refused) to blend the two clips over the cut (params sets a plugin transition's own settings) — this renders in both the preview and the exported file, and appears in the Inspector's 'Transition to Next Clip' section. Returns { clipId, kind, entry, exit } or, for cross-clip, { clipId, nextClipId, type, transitionId, duration }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				entry: {
					type: "string",
					description: "Entrance transition preset, or a registered owner/name id for a text or SVG clip.",
				},
				exit: {
					type: "string",
					description: "Exit transition preset, or a registered owner/name id for a text or SVG clip.",
				},
				nextClipId: {
					type: "string",
					description:
						"Cross-clip mode: the adjacent clip after clipId on the same track. Blends the two clips instead of animating one.",
				},
				// The built-ins are BUILT_IN_TRANSITIONS in
				// packages/actioneditor-core/src/video/transition-builtins.ts.
				type: builtInOrRegistered(
					["crossfade", "dipToBlack", "dipToWhite", "wipe", "slide", "zoom", "push"],
					{
						description:
							"Cross-clip blend type: a built-in (crossfade, dipToBlack, dipToWhite, wipe, slide, zoom, push) or a plugin transition's owner/name id.",
						default: "crossfade",
					},
				),
				params: {
					type: "object",
					additionalProperties: true,
					description:
						"Cross-clip, plugin transitions only: values for the settings that transition declares, by key, over its defaults. A key it does not declare is left out and listed in ignoredParams. The built-ins take direction and softness instead.",
				},
				direction: {
					type: "string",
					enum: ["left", "right", "up", "down"],
					description: "Cross-clip wipe/slide/push direction.",
				},
				softness: {
					type: "number",
					description: "Cross-clip wipe edge softness, 0..1.",
				},
				duration: {
					type: "number",
					description:
						"Transition seconds (text/graphics default 0.6; media 0.8; cross-clip default 1). Clamped to the shorter clip's overlap.",
				},
				easing: { type: "string" },
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				kind: { type: "string" },
				entry: { type: ["string", "null"] },
				exit: { type: ["string", "null"] },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_keyframes",
		description:
			"Set RAW keyframes on any clip — text, media, or svg/shape/sticker — for full manual animation. Graphics animate position, scale, rotation and opacity from keyframes in both the preview and the export; the other properties below apply to text and media. Each keyframe: { time (s), property, value, easing? }. Supported properties: position.x, position.y (media: px from canvas centre; text and graphics: 0..1; or set units), scale.x, scale.y, rotation (deg), opacity (0..1), anchor.x, anchor.y, crop.x/y/width/height, rotate3d.x/y/z, perspective. MERGES BY PROPERTY: this replaces only the properties you include and preserves any others already set on the clip (including a prior editor_set_motion_path), so you can layer animations across calls. Pass replace:true to overwrite the clip's entire keyframe list instead. Returns { clipId, count, total, positionUnits, boxAt (media) or pointAt: canvas px from top-left }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				keyframes: {
					type: "array",
					items: {
						type: "object",
						properties: {
							time: { type: "number" },
							property: { type: "string" },
							value: { type: "number" },
							easing: { type: "string" },
						},
						required: ["time", "property", "value"],
					},
				},
				replace: {
					type: "boolean",
					description:
						"Overwrite ALL keyframes on the clip instead of merging by property.",
					default: false,
				},
				units: {
					type: "string",
					enum: ["px", "fraction"],
					description:
						"What your position values are in (px from canvas centre, as the Inspector shows, or 0..1 of the canvas); converted to the clip's own. Omit to write raw.",
				},
			},
			required: ["clipId", "keyframes"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				count: { type: "number" },
				total: { type: "number" },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_motion_path",
		description:
			"Move a clip along a path by generating position keyframes from waypoints. Works on text, media, and svg/shape/sticker clips. points:[{x,y,time?}] with x/y as 0..1 canvas fractions; time is seconds (auto-spread across the clip if omitted). Converts to the engine's pixel space for media and 0..1 for text and graphics. Replaces only position.x/position.y keyframes and preserves any scale/opacity/rotation keyframes set separately (and vice versa). The path also appears in the editor's Motion Path panel, so a person can drag its points afterwards. Returns { ok, clipId, kind, points } where points is the number of waypoints applied.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				points: {
					type: "array",
					items: {
						type: "object",
						properties: {
							x: { type: "number" },
							y: { type: "number" },
							time: { type: "number" },
						},
						required: ["x", "y"],
					},
				},
				easing: { type: "string" },
			},
			required: ["clipId", "points"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				points: {
					type: "number",
					description: "Number of waypoints applied as position keyframes.",
				},
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_animate_text",
		description:
			"Apply a text-animation preset to a text clip (fade, slide-up/down/left/right, scale, pop, bounce, blur, flip, typewriter, word-by-word, wave, glitch, rainbow, …, or the owner/name id of one a plugin registered in that editor; an unknown one is refused), with optional in/out durations. Returns { clipId, preset }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				preset: builtInOrRegistered(TEXT_ANIMATION_NAMES, {
					description:
						"A built-in, or the owner/name id of a text animation a plugin registered in that editor.",
				}),
				inDuration: { type: "number" },
				outDuration: { type: "number" },
			},
			required: ["clipId", "preset"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				preset: { type: "string" },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_scene3d",
		description:
			"Add a 3D SCENE: a rectangle of the canvas (x, y, width, height as 0..1 canvas fractions; 1 x 1 fills the frame) into which a live Three.js world is drawn, with its own camera, lights and background. The same renderer runs in preview and export, so there is no bake. The world inside is METRES: ground at y = 0, a person ~1.7 m, cameraY 1.6 is eye level. followClipId keeps the camera on a moving object. Put objects in it with editor_add_object3d; animate the camera or lights with editor_set_keyframes on the sceneId. ops: add, update (pass sceneId), remove, list. Returns { sceneId, trackId, camera, lights, viewport }. Read action-editor://skills/scene3d",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "remove", "list"],
					default: "add",
				},
				sceneId: { type: "string", description: "Required for update/remove." },
				trackId: { type: "string" },
				name: { type: "string" },
				start: { type: "number", description: "Timeline seconds.", default: 0 },
				duration: { type: "number", description: "Seconds.", default: 10 },
				x: {
					type: "number",
					description: "Viewport centre X, 0..1 of the canvas.",
					default: 0.5,
				},
				y: {
					type: "number",
					description: "Viewport centre Y, 0..1 of the canvas.",
					default: 0.5,
				},
				width: {
					type: "number",
					description: "Viewport width as a fraction of the canvas.",
					default: 1,
				},
				height: {
					type: "number",
					description: "Viewport height as a fraction of the canvas.",
					default: 1,
				},
				opacity: { type: "number", description: "0..1.", default: 1 },
				background: {
					type: "string",
					description:
						"'transparent' (composites over the layers below) or a CSS colour.",
					default: "transparent",
				},
				cameraX: { type: "number", description: "Camera position, metres." },
				cameraY: {
					type: "number",
					description: "Camera height, metres (1.6 is eye level).",
				},
				cameraZ: { type: "number", description: "Camera distance, metres." },
				lookAtX: { type: "number", description: "Point of interest, metres." },
				lookAtY: { type: "number", description: "Point of interest, metres." },
				lookAtZ: { type: "number", description: "Point of interest, metres." },
				fov: {
					type: "number",
					description: "Field of view in degrees.",
					default: 45,
				},
				followClipId: {
					type: "string",
					description:
						"Object3D clip id to keep framed. Resolved per frame against where the object actually is, so it holds on a character walking across the scene. Pass 'none' to unbind. A follow overrides lookAtX/Y/Z.",
				},
				followMode: {
					type: "string",
					enum: ["aim", "track"],
					description:
						"'aim' pans and tilts from a fixed position; 'track' keeps its distance and rides along.",
					default: "aim",
				},
				followOffsetX: {
					type: "number",
					description:
						"track only: camera position relative to the target, metres. Defaults to whatever gap the camera currently has, preserving your framing.",
				},
				followOffsetY: { type: "number", description: "track only, metres." },
				followOffsetZ: { type: "number", description: "track only, metres." },
				aimHeight: {
					type: "number",
					description:
						"Fraction of the target's height to aim at, 0..1 (0.9 is the head; an object's origin is at its feet).",
					default: 0.9,
				},
				ambient: {
					type: "number",
					description:
						"Ambient light intensity, the fill every surface gets. 0 leaves anything the key light misses black.",
					default: 0.6,
				},
				lightIntensity: {
					type: "number",
					description:
						"Directional (key) light intensity (a new scene starts at 1.2).",
				},
				lightColor: {
					type: "string",
					description:
						"Directional light CSS colour, e.g. '#ffd9a0' for warm sun.",
				},
				lightX: {
					type: "number",
					description:
						"Direction the key light comes from, metres. Off to one side and above (e.g. 3, 5, 4) gives faces shape; straight on flattens them.",
				},
				lightY: { type: "number", description: "Key light direction, metres." },
				lightZ: { type: "number", description: "Key light direction, metres." },
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				sceneId: { type: "string" },
				trackId: { type: "string" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_object3d",
		description:
			"Put an OBJECT in a 3D scene: a primitive, a GLB/GLTF model, or a rigged .vrm avatar (kind avatar, lip-syncs). Positions are METRES (ground y = 0); scale multiplies the authored size, so read boundsMeters from op:'list' once loaded to catch a model authored in cm. op:'update' edits in place and keeps the clipId with its speech, actions and keyframes. op:'action' plays a clip the rig ships with (rigging.actions). op:'take' walks a route and takes path [{x, z, y?, t?}], not waypoints. op:'speech' lip-syncs to existing audio (mediaId or audioUrl). ops: add, update, remove, list, action, take, speech. Returns { clipId, sceneId, transform }. Read action-editor://skills/scene3d",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "remove", "list", "action", "take", "speech"],
					default: "add",
				},
				clipId: {
					type: "string",
					description: "Required for update/remove/action/take/speech.",
				},
				audioUrl: {
					type: "string",
					description:
						"op:'speech' — audio to lip-sync to, as a URL. Use mediaId for something already in the library.",
				},
				intensity: {
					type: "number",
					description:
						"op:'speech' — scales how far the mouth opens; raise it for a quiet recording.",
					default: 1,
				},
				path: {
					type: "array",
					description:
						"op:'take' route [{x, z, y?, t?}, ...] in metres, at least 2 points (not `waypoints`). t is timeline seconds for a point that must hit a beat.",
					items: {
						type: "object",
						properties: {
							x: { type: "number" },
							y: { type: "number" },
							z: { type: "number" },
							t: { type: "number" },
						},
						required: ["x", "z"],
					},
				},
				gait: {
					type: "string",
					enum: ["walk", "jog", "run"],
					description:
						"op:'take' — locomotion cycle for the route; also sets the pace when points have no 't'.",
					default: "walk",
				},
				faceTravel: {
					type: "boolean",
					description:
						"op:'take' — turn to face the direction of travel. False keeps rotationY, e.g. for a character backing away.",
					default: true,
				},
				tolerance: {
					type: "number",
					description:
						"op:'take' — how far playback may deviate from the route, metres. Larger gives fewer keyframes.",
					default: 0.02,
				},
				replace: {
					type: "boolean",
					description:
						"op:'take' — replace this object's keyframes and actions. False appends (only safe if the routes do not overlap in time).",
					default: true,
				},
				sceneId: {
					type: "string",
					description:
						"Which scene holds this object. Optional when the project has exactly one scene.",
				},
				trackId: { type: "string" },
				name: { type: "string" },
				kind: {
					type: "string",
					enum: ["primitive", "glb", "avatar"],
					description:
						"Defaults to primitive, or glb when mediaId/modelUrl is given. Use avatar for a .vrm that should lip-sync.",
				},
				primitive: {
					type: "string",
					enum: ["box", "sphere", "plane", "cylinder", "cone"],
					description:
						"Shape of a primitive. Valid on op:'update' too, which reshapes the object in place rather than making a new one.",
				},
				color: {
					type: "string",
					description:
						"CSS colour. On a primitive this is the shape's own colour; on a model it is a material override, narrowed to one mesh with targetMesh. Valid on op:'update' to recolour in place.",
				},
				mediaId: {
					type: "string",
					description:
						"Library id of a .glb/.gltf/.vrm (preferred over modelUrl; saved with the project). On op:'update' swaps the model, keeping the clipId. op:'speech': the audio.",
				},
				modelUrl: { type: "string", description: "Remote model URL." },
				node: {
					type: "string",
					description:
						"Instance only this named child of the model (names from op:'list' nodes). Its transform is then an OFFSET from where the node sits in the file.",
				},
				hideNodes: {
					type: "array",
					items: { type: "string" },
					description:
						"Named children to drop from the model, by name from op:'list' nodes.",
				},
				targetMesh: {
					type: "string",
					description:
						"Limit a colour/texture/material change to this mesh (op:'list' meshNames). Without it every mesh changes; a texture on a multi-mesh model is refused.",
				},
				roughness: {
					type: "number",
					description:
						"0 (mirror) to 1 (matte). Applies to the object's material.",
				},
				metalness: {
					type: "number",
					description: "0 (dielectric) to 1 (metal).",
				},
				emissive: {
					type: "string",
					description:
						"CSS colour the surface gives off regardless of the scene lights — for a screen, a lamp, a firefly.",
				},
				emissiveIntensity: {
					type: "number",
					description: "Multiplier.",
					default: 1,
				},
				textureMediaId: {
					type: "string",
					description:
						"Library id of an image or video painted onto the surface. A video texture is seeked to the frame being drawn, so it scrubs and exports.",
				},
				textureUrl: {
					type: "string",
					description: "Remote image/video texture URL.",
				},
				textureRepeat: {
					type: "number",
					description:
						"Tile the texture this many times across each axis; with scrollX/scrollY a still becomes flowing water.",
					default: 1,
				},
				scrollX: {
					type: "number",
					description:
						"Slide the texture across the surface, UV units per second. 0.05 is a slow drift; combine with textureRepeat on a tiling image and a still becomes a current, with no video and no shader.",
				},
				scrollY: {
					type: "number",
					description: "Texture scroll on the other axis.",
				},
				textureLoop: {
					type: "boolean",
					description: "Video textures: restart when the file runs out.",
					default: true,
				},
				textureOffset: {
					type: "number",
					description:
						"Video textures: seconds into the file that the clip's start maps to.",
				},
				start: {
					type: "number",
					description:
						"Timeline seconds when the object appears (defaults to the scene's start). Valid on op:'update' to move it later or earlier.",
				},
				duration: {
					type: "number",
					description:
						"Seconds it stays before disappearing (defaults to the scene's duration); start + duration is when it leaves the shot. Valid on op:'update' to shorten or extend its stay.",
				},
				x: { type: "number", description: "Metres, +x is right." },
				y: { type: "number", description: "Metres, ground is 0." },
				z: { type: "number", description: "Metres, +z is toward the camera." },
				rotationX: { type: "number", description: "Degrees." },
				rotationY: {
					type: "number",
					description:
						"Degrees about Y. On add/update this is the object's facing; on op:'take' it is the heading used when not travelling, or when faceTravel is false.",
				},
				rotationZ: { type: "number", description: "Degrees." },
				scale: {
					type: "number",
					description:
						"Uniform multiplier on the authored size (1 = as authored).",
				},
				scaleX: { type: "number" },
				scaleY: { type: "number" },
				scaleZ: { type: "number" },
				opacity: { type: "number", description: "0..1.", default: 1 },
				lookAt: {
					type: "string",
					description:
						"Where a rigged avatar's head and eyes aim: 'camera', 'none' (straight ahead), or another object's clipId so two characters face each other.",
					default: "camera",
				},
				action: {
					type: "string",
					description:
						"op:'action' — a verb (walk, run, jog, wave, raiseHand, lowerHand, talk, idle, sit, stand, lie, eat, lift) or clip name the rig has (op:'list' rigging.actions).",
				},
				loop: {
					type: "boolean",
					description:
						"op:'action' — repeat for the action's window. Defaults to true for a walk along a path or an action with no duration, false for a timed one-shot like a wave, which holds its last pose.",
				},
				toX: {
					type: "number",
					description:
						"op:'action' — walk to this X, metres. Walk clips are authored in place, so the character is slid here; omit duration to time it from gait speed.",
				},
				toZ: {
					type: "number",
					description: "op:'action' — walk to this Z, metres.",
				},
				attachClipId: {
					type: "string",
					description:
						"Parent this object to a bone of the holder's clipId ('none' detaches); pair with action:'lift' on the holder to hold a prop.",
				},
				attachBone: {
					type: "string",
					description:
						"Bone on the attachClipId character to follow; Mixamo names like mixamorig:LeftHand also work.",
					default: "RightHand",
				},
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				sceneId: { type: "string" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_particle",
		description:
			"Attach a particle effect (dissolve, explode, implode, confetti, dust, sparkle, disintegrate, pixelate, shatter, morph — or a preset id, built in or the owner/name id of one a preset pack or plugin registered in that editor) to a clip. An unknown type or id is refused. Persists in the saved template and composites into rendered video. Returns { clipId, effectId, type }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				type: {
					type: "string",
					description: "Particle effect type, or a preset id (a registered owner/name id included).",
				},
				start: { type: "number" },
				duration: { type: "number" },
			},
			required: ["clipId", "type"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				effectId: { type: "string" },
				type: { type: "string" },
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_presenter",
		description:
			"Add an AI PRESENTER that narrates a script: Kokoro TTS speech, a baked talking-presenter video, the narration audio and karaoke captions, synced and re-editable in the Inspector. mode talking-object is a 2.5D puppet from an AI subject or uploaded image; avatar is a 3D VRM/GLB. The baked presenter is transparent: the alpha is carried in the frames, so leave `background` unset. For a dialogue in one 3D shot use placement:'in-scene' and call once per line with the speaker's objectClipId and start (each result's speechEnd is where the reply starts). Slow; may return a running job to poll with mcp_job_status. Returns { clipId, mode, voiceId, words }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				script: {
					type: "string",
					description: "What the presenter should say (narration).",
				},
				translation: {
					type: "string",
					description:
						"Spoken text when the script language differs from the Kokoro voice. The script stays as written. Omit it and the tab asks a GPU to translate before speaking. Voice clones are not translated.",
				},
				mode: {
					type: "string",
					enum: ["talking-object", "avatar"],
					description:
						"talking-object (2.5D/3D puppet) or avatar (3D VRM/GLB human; the default in-scene).",
				},
				voiceId: {
					type: "string",
					description:
						"Kokoro voice id; audition with ai_list_voices / ai_preview_voice.",
					default: "af_heart",
				},
				position: {
					type: "string",
					enum: ["corner", "side", "center", "full"],
					description: "Placement on the canvas.",
					default: "corner",
				},
				size: {
					type: "number",
					description: "Presenter size as 0..1 of the canvas.",
					default: 0.3,
				},
				background: {
					type: "string",
					description:
						"Fallback card colour (CSS), used only where transparency cannot be baked. Normally leave unset: the presenter is transparent.",
					default: "#0b0b12",
				},
				talkingObjectSource: {
					type: "string",
					enum: ["ai", "upload"],
					description:
						"talking-object: AI-generated subject or an uploaded character image.",
					default: "ai",
				},
				talkingObjectSubject: {
					type: "string",
					description:
						"talking-object AI: what to generate, e.g. 'a friendly robot mascot'.",
				},
				uploadedCharacterUrl: {
					type: "string",
					description:
						"talking-object upload: public, CORS-accessible image URL of the character.",
				},
				talkingObjectMode: {
					type: "string",
					enum: ["2d", "3d"],
					description:
						"talking-object visual tier (3d needs avatarCustomGlbUrl).",
					default: "2d",
				},
				avatarPresetId: {
					type: "string",
					description: "avatar: preset id from the avatar manifest.",
				},
				avatarId: {
					type: "string",
					description:
						"Library avatar. When that row has modelUrl, prefills avatarCustomGlbUrl. Compose / AI Scene still use sourceImages.",
				},
				avatarCustomGlbUrl: {
					type: "string",
					description:
						"avatar: custom .vrm/.glb, e.g. an editor_generate_mesh TRELLIS mesh (Mixamo idle + speech morphs). Prefill from a library avatar's modelUrl.",
				},
				placement: {
					type: "string",
					enum: ["overlay", "in-scene"],
					description:
						"avatar only. 'overlay' bakes a transparent video over the frame (position/size apply); 'in-scene' puts the avatar in a 3D scene as an object.",
					default: "overlay",
				},
				sceneId: {
					type: "string",
					description:
						"placement:'in-scene' — which scene to join. Defaults to the only scene, or creates one.",
				},
				objectClipId: {
					type: "string",
					description:
						"placement:'in-scene' — give this line to an EXISTING character (a clipId a previous call returned) instead of adding another. Implies in-scene.",
				},
				start: {
					type: "number",
					description:
						"placement:'in-scene' — timeline seconds this line begins; audio, captions and mouth shift together. Chain from the previous speechEnd.",
					default: 0,
				},
				exaggeration: {
					type: "number",
					description:
						"Clone expressiveness 0–1.5. Applied when voiceId is a Chatterbox clone.",
				},
				talkingObjectMouthSet: {
					type: "string",
					description:
						"talking-object: mouth-shape set id from the presenter inspector (ops already apply this).",
				},
			},
			required: ["script"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				clipId: { type: "string" },
				sceneId: { type: "string" },
				placement: { type: "string" },
				turns: {
					type: "number",
					description: "in-scene: lines this character has spoken so far.",
				},
				speechEnd: {
					type: "number",
					description: "in-scene: seconds at which their last line ends.",
				},
				mode: { type: "string" },
				voiceId: { type: "string" },
				words: {
					type: ["number", "array"],
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_voiceover",
		description:
			"Add a NARRATION VOICEOVER with no on-screen presenter: Kokoro TTS speaks the script into an audio clip and by default adds karaoke captions (Whisper-aligned timing, your script as the text). Adding captions replaces existing caption tracks so stale transcript karaoke cannot drift. Use editor_add_presenter when you also want a character on screen. fontSize is canvas pixels; omit it for the resolution-aware default (~4.4% of the short side). Slow; may return a running job to poll with mcp_job_status. Returns { ok, clipId, trackId, voiceId, durationSec, words, captionsAdded, captionsTrackId?, captionTimingSource?, clearedCaptionCount?, fontSizeCorrected? }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				script: { type: "string", description: "The narration text to speak." },
				translation: {
					type: "string",
					description:
						"Spoken text when the script language differs from the Kokoro voice. Captions follow these words. Omit it and the tab asks a GPU to translate before speaking. Voice clones are not translated.",
				},
				voiceId: {
					type: "string",
					description:
						"Kokoro voice id; audition with ai_list_voices / ai_preview_voice.",
					default: "af_heart",
				},
				speed: {
					type: "number",
					description: "Speech rate 0.5–2.",
					default: 1,
				},
				exaggeration: {
					type: "number",
					description:
						"Clone expressiveness 0–1.5. Applied when voiceId is a Chatterbox clone.",
				},
				start: {
					type: "number",
					description: "Timeline start in seconds.",
					default: 0,
				},
				captions: {
					type: "boolean",
					description: "Add synced karaoke captions. false for voice only.",
					default: true,
				},
				transcribeForSync: {
					type: "boolean",
					description:
						"Whisper-align caption timing to the TTS audio; the caption text stays your script. false is a faster even-split approximation.",
					default: true,
				},
				position: {
					type: "string",
					enum: ["top", "center", "bottom"],
					description: "Caption vertical position.",
					default: "bottom",
				},
				fontFamily: { type: "string" },
				fontSize: {
					type: "number",
					description:
						"Karaoke caption size in canvas pixels. Omit for the resolution-aware default (~48 at 1080p, ~96 at 4K); under 4% of the short side is replaced by it (result.fontSizeCorrected).",
				},
				color: { type: "string" },
				backgroundColor: { type: "string" },
				wordsPerLine: { type: "number" },
				lines: { type: "number" },
				wordsPerChunk: {
					type: "number",
					description: "Max words per caption block.",
					default: 8,
				},
				maxChunkDuration: {
					type: "number",
					description: "Max seconds per caption block.",
					default: 5,
				},
				animationStyle: builtInOrRegistered(CAPTION_ANIMATION_NAMES, {
					description:
						"Caption animation: a built-in, or the owner/name id of one a plugin registered in that editor (an unknown one is refused).",
					default: "word-highlight",
				}),
				trackId: {
					type: "string",
					description:
						"Existing audio track to add the voiceover to (optional).",
				},
			},
			required: ["script"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				voiceId: { type: "string" },
				durationSec: { type: "number" },
				words: { type: "number" },
				captionsAdded: { type: "boolean" },
				captionsTrackId: { type: "string" },
				captionTimingSource: {
					type: "string",
					enum: ["whisper", "even"],
					description:
						"How karaoke word times were derived (whisper = aligned to TTS).",
				},
				clearedCaptionCount: {
					type: "number",
					description: "Prior subtitles removed before adding VO karaoke.",
				},
			},
			required: ["clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_render_preview",
		description:
			"Render the CURRENT project to a still IMAGE at a time, upload it, and return its public URL: the way to VERIFY authoring as you go, and the still-export path (jpg/png/webp). Sample several times (opening title, each slide, mid-transition, final CTA), not only 0. `quality` as a string is a size tier, as a number JPEG/WebP compression; width or height alone keeps the project aspect. A 4K still of 720p footage is still 720p: run editor_prepare_export_sources first or pass prepareSources:true. Returns { ok, imageUrl, time, width, height, format, captionsHidden }. nextStep offers an optional media_understand layout check. Read action-editor://skills/template-authoring",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				time: {
					type: "number",
					description: "Seconds into the timeline.",
					default: 0,
				},
				usePlayhead: {
					type: "boolean",
					description: "Capture at the editor playhead instead of `time`.",
					default: false,
				},
				format: { type: "string", enum: ["jpg", "png", "webp"] },
				// A type union instead of anyOf: `pattern` binds only a string and
				// `minimum`/`maximum` only a number, so each branch keeps its rule.
				quality: {
					type: ["string", "number"],
					pattern: "^(480p|720p|1080p|1440p|4k|project)$",
					minimum: 1,
					maximum: 100,
					description:
						"String = size tier 480p|720p|1080p|1440p|4k|project; number = JPEG/WebP compression 1–100 (90 if omitted).",
				},
				width: {
					type: "number",
					description:
						"Output width px. On its own the height follows the project aspect ratio.",
				},
				height: {
					type: "number",
					description:
						"Output height px. On its own the width follows the project aspect ratio.",
				},
				hideCaptions: { type: "boolean", description: "Omit caption tracks in this still only.", default: false },
				prepareSources: {
					type: "boolean",
					description:
						"Upscale timeline footage below this size first (Real-ESRGAN on a GPU box, persisted). Off here so a QC still never starts a multi-minute job.",
					default: false,
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				imageUrl: { type: "string" },
				time: { type: "number" },
				width: { type: "number" },
				height: { type: "number" },
				format: { type: "string" },
				captionsHidden: { type: "boolean" },
				preparedSources: { type: "number" },
			},
			required: ["ok", "imageUrl"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_render_gif",
		description:
			"Render a short silent looping ANIMATED GIF of the CURRENT in-browser project, upload it, and return its public URL. Same compositor as the video export, so overlays, captions and the presenter all appear. Capped at 15 seconds — GIF is indexed-colour and intra-only, so a longer loop is a file nobody can post; use editor_export_video for the whole timeline. Range: startTime + (endTime or duration), or usePlayhead:true to start where the playhead sits. frameRate 8/12/15 (default 12) — higher fps multiplies file size on a format with no inter-frame compression. SIZE: `quality` tier or exact pixels, one axis is enough. Long-running — poll mcp_job_status. Returns { ok, gifUrl, startTime, endTime, durationSec, frameRate, width, height, fileSize }. This is NOT the QC path — use editor_render_preview stills for layout checks.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				startTime: {
					type: "number",
					description: "Seconds into the timeline to start the loop.",
					default: 0,
				},
				endTime: {
					type: "number",
					description: "Seconds to end at. Wins over `duration`.",
				},
				duration: {
					type: "number",
					description:
						"Loop length in seconds when endTime is omitted (5 when neither is given).",
				},
				usePlayhead: {
					type: "boolean",
					description: "Start the loop at the editor playhead.",
					default: false,
				},
				frameRate: {
					type: "number",
					enum: [8, 12, 15],
					description: "GIF frame rate.",
					default: 12,
				},
				quality: {
					type: "string",
					enum: ["480p", "720p", "1080p", "1440p", "4k", "project"],
					description: "Size tier. Ignored when width/height are given.",
				},
				width: {
					type: "number",
					description: "Output width px; height follows the aspect ratio.",
				},
				height: {
					type: "number",
					description: "Output height px; width follows the aspect ratio.",
				},
				hideCaptions: { type: "boolean", description: "Omit caption tracks from the GIF.", default: false },
				prepareSources: {
					type: "boolean",
					description:
						"Persist-upscale footage below this size first. Defaults on when anything qualifies and a GPU box with realesrgan is up.",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				gifUrl: { type: "string" },
				startTime: { type: "number" },
				endTime: { type: "number" },
				durationSec: { type: "number" },
				frameRate: { type: "number" },
				width: { type: "number" },
				height: { type: "number" },
				fileSize: { type: "number" },
				warning: { type: "string" },
			},
			required: ["ok", "gifUrl"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_export_video",
		description:
			"Export the CURRENT project to a video file (mp4, webm, mov) at any size, upload it, and return its public URL, without saving a template first. Size is a `quality` tier or exact pixels (one axis is enough; pixels win). Encoder ceiling: vp9/av1/h265 stop at 1080p and any timeline over 2 minutes at 1080p30, so above 1080p needs h264/mp4 under 2 minutes; otherwise the result comes back capped with cappedReason. Long-running: poll mcp_job_status. For publishing use generate_run instead; this skips the Merge Data table. Returns { ok, videoUrl, format, codec, width, height, durationSec, preparedSources }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				format: {
					type: "string",
					enum: ["mp4", "webm", "mov"],
					description: "Container.",
					default: "mp4",
				},
				codec: {
					type: "string",
					enum: ["h264", "h265", "vp9", "av1"],
					description: "Video codec. Defaults to h264, or vp9 for webm.",
				},
				quality: {
					type: "string",
					enum: ["480p", "720p", "1080p", "1440p", "4k", "project"],
					description: "Size tier. Ignored when width/height are given.",
				},
				width: {
					type: "number",
					description: "Output width px; height follows the aspect ratio.",
				},
				height: {
					type: "number",
					description: "Output height px; width follows the aspect ratio.",
				},
				frameRate: { type: "number", description: "Frames per second." },
				fastExport: {
					type: "string",
					enum: ["off", "auto", "source"],
					description:
						"Fast export: copy untouched source video (and its sound) instead of encoding it again, and encode only stretches that have to be drawn (overlays, trims between key frames). Drawn stretches are saved in chunks, so exporting again after an edit redraws only the chunks that changed. 'auto' copies only when the footage already is the size and codec asked for; 'source' writes the footage's own size, codec and frame rate, whatever size was asked; 'off' always encodes. Omitted: 'auto' for a timeline of 10 minutes or more, 'off' for a shorter one. Not held by the encoder ceiling. Falls back to the normal export when the timeline does not allow it; the result has fastExport { copiedSec, encodedSec, joins, reusedSec, soundCopiedSec }, or fastExportSkipped with the reason when it was asked for by name.",
				},
				prepareSources: {
					type: "boolean",
					description:
						"Persist-upscale footage below the export size first. Default true when anything qualifies; false encodes now with the softer per-frame Lanczos fallback. Off by default with fastExport.",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				videoUrl: { type: "string" },
				format: { type: "string" },
				codec: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				durationSec: { type: "number" },
				preparedSources: { type: "number" },
				warning: { type: "string" },
			},
			required: ["ok", "videoUrl"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_export_audio",
		description:
			"Export the CURRENT in-browser project's audio mix (every audio track, voiceover and clip soundtrack) to a file, upload it, and return its public URL. No video is encoded, so this is fast even on a long timeline. format wav|aac|mp3|flac|ogg (default wav). Long-running for long timelines — poll mcp_job_status. Returns { ok, audioUrl, format, durationSec, fileSize }. There is no size argument: audio has no pixels.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				format: {
					type: "string",
					enum: ["wav", "aac", "mp3", "flac", "ogg"],
					description: "Audio container/codec.",
					default: "wav",
				},
				sampleRate: {
					type: "number",
					enum: [44100, 48000, 96000],
					description: "Sample rate in Hz.",
					default: 48000,
				},
				bitrate: {
					type: "number",
					description: "Bitrate in kbps for lossy formats.",
					default: 256,
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				audioUrl: { type: "string" },
				format: { type: "string" },
				durationSec: { type: "number" },
				fileSize: { type: "number" },
			},
			required: ["ok", "audioUrl"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_list_export_sources",
		description:
			"List the footage on the CURRENT timeline that is BELOW a given export size and would be upscaled — read-only, no jobs started. Answers 'is a 4K export of this project actually 4K?'. Pass the same size args you would give editor_export_video (`quality` tier or width/height, one axis is enough). Returns { ok, targetWidth, targetHeight, totalChunks, sources[], alreadyPrepared[], boxReady }. Each source names the parent media, its real pixels, the window of it the timeline uses, the Real-ESRGAN step (2x or 4x) and how many 45-second worker passes it takes — so you can tell the user the cost before committing. `boxReady:false` means no GPU box has the realesrgan bundle: run worker_status then worker_prefetch bundle 'realesrgan'. Text, captions, shapes and audio are never listed; they have no source pixels to sharpen.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				quality: {
					type: "string",
					enum: ["480p", "720p", "1080p", "1440p", "4k", "project"],
					description: "Size tier to test against.",
				},
				width: { type: "number", description: "Export width px." },
				height: { type: "number", description: "Export height px." },
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				targetWidth: { type: "number" },
				targetHeight: { type: "number" },
				totalChunks: { type: "number" },
				sources: { type: "array", items: { type: "object" } },
				alreadyPrepared: { type: "array", items: { type: "object" } },
				boxReady: { type: "boolean" },
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_prepare_export_sources",
		description:
			"Persist-upscale every timeline source that is below a given export size, ONCE, then re-point the clips at the sharp copies. This is the real fix for '720p footage in a 4K export' — the export-time Lanczos pass is a per-frame blur that is never saved, while this produces actual files. For a long upload cut down to a short clip it cuts out just the window the timeline uses (in SOURCE time, so a speed change is not baked in), upscales that, and keeps the long original in the library so extend-trim, transcripts and other clips still work. Chunks anything over the worker's 45-second cap and concatenates. Needs a GPU box with the realesrgan bundle — check editor_list_export_sources `boxReady`, then worker_status / worker_prefetch bundle 'realesrgan'. Long-running — poll mcp_job_status. Returns { ok, prepared[], failed[], skipped[] }; each prepared entry carries sourceLineage so later transcript / clip_* calls use the PARENT media id and parent time. Stops on the first failure rather than exporting a mix of sharp and soft footage; children that landed are kept and reused next time.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				quality: {
					type: "string",
					enum: ["480p", "720p", "1080p", "1440p", "4k", "project"],
					description: "Size tier to prepare for.",
				},
				width: { type: "number", description: "Export width px." },
				height: { type: "number", description: "Export height px." },
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				targetWidth: { type: "number" },
				targetHeight: { type: "number" },
				prepared: { type: "array", items: { type: "object" } },
				failed: { type: "array", items: { type: "object" } },
				skipped: { type: "array", items: { type: "object" } },
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_save_template",
		description:
			"Save the CURRENT project as a re-editable template (ShotStack-shaped edit JSON) and return its templateId. Without templateId it saves onto the template this session opened or last saved (a new project creates a row); asNew: true makes a new row instead. A save over a version saved elsewhere since is refused unless force: true. Pass pipelineId so Save attaches a template group even on a headless worker. Then follow nextStep: if nextStep.tool is pipeline_list the template is unfiled, so ask which pipeline and do not tell the user the video is done. Do not call pipeline_set_generate_section unless nextStep says to, and do not jump to template_render_video. Returns { ok, templateId, name, saved: created|overwrote, pipelineId?, nextStep }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Template name (defaults to the project name).",
				},
				templateId: {
					type: "string",
					description:
						"Overwrite this saved template (PATCH { edit }). Clone builtins first.",
				},
				asNew: {
					type: "boolean",
					description: "Save as a new template row, leaving the opened one as it is.",
				},
				force: {
					type: "boolean",
					description: "Overwrite even if the template was saved elsewhere since this session loaded it.",
				},
				pipelineId: {
					type: "string",
					description:
						"Destination pipeline; defaults to editor_begin's or the connected Generate tab's. With none, the template is unfiled and nextStep asks which.",
				},
				templateGroupId: {
					type: "string",
					description:
						"Video group this save belongs to. Copies a still-shared slot before overwrite so the default wrap stays intact.",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				templateId: { type: "string" },
				name: { type: "string" },
				saved: { type: "string" },
				pipelineId: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "templateId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_edit_clip",
		description:
			"Timeline surgery on one clip: delete (leave a hole; later clips keep their times), rippleDelete (close the gap on that track only — later clips on the same track slide left; other tracks stay put), rippleDeleteRange (remove start..end from every track and pull everything after it left: clips across the edges are cut at the right source point; captions, markers and keyframes follow; new ids for cut pieces are returned), split, duplicate, move, trim, trimToPlayhead, slip (shift source content without moving the clip), slide (move the clip, absorbing the change into its neighbours), roll (move the cut between two adjacent clips), separateAudio (detach a video's audio onto its own track), copy, paste, setVolume, setPan, nest (group clips into a reusable compound clip). Pass `op` plus that op's fields. Text, shape, SVG and sticker clips accept delete, duplicate, move and trim — for those and for images, trim's inPoint/outPoint are read as the clip's timeline in and out, since there is no source footage behind them; the other ops are media-only and say so. Every op is a single undoable step — use editor_history to reverse one. Returns { ok, op, ...opResult }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"delete",
						"rippleDelete",
						"rippleDeleteRange",
						"split",
						"duplicate",
						"move",
						"trim",
						"trimToPlayhead",
						"slip",
						"slide",
						"roll",
						"separateAudio",
						"copy",
						"paste",
						"setVolume",
						"setPan",
						"nest",
					],
					description: "Which edit to perform.",
				},
				clipId: {
					type: "string",
					description:
						"Target clip: media, or text/shape/svg/sticker for delete, duplicate, move, trim. Required except for paste (copy buffer), roll (left/rightClipId), nest (clipIds), rippleDeleteRange (start/end).",
				},
				start: {
					type: "number",
					minimum: 0,
					description: "Range start (s), for rippleDeleteRange.",
				},
				end: {
					type: "number",
					description: "Range end (s), for rippleDeleteRange.",
				},
				trackIds: {
					type: "array",
					items: { type: "string" },
					description:
						"rippleDeleteRange: only these tracks. Default every track except the background.",
				},
				clipIds: {
					type: "array",
					items: { type: "string" },
					description: "Clips to copy, or to group for `nest` (2 or more).",
				},
				trackId: {
					type: "string",
					description: "Destination track for move and paste.",
				},
				time: {
					type: "number",
					description:
						"Seconds. Split point for `split`; playhead for `trimToPlayhead`; timeline start for `move` and `paste`.",
				},
				delta: {
					type: "number",
					description:
						"Seconds to shift, for slip, slide and roll. May be negative.",
				},
				inPoint: {
					type: "number",
					description: "Source in point (s) for trim; timeline in on an image or graphic.",
				},
				outPoint: {
					type: "number",
					description: "Source out point (s) for trim; timeline out on an image or graphic.",
				},
				extend: {
					type: "boolean",
					description:
						"Let a trim past a sharpened (export-prepared) clip's window recut a wider one from its parent on a GPU box (minutes). Without it: { ok: false, needsExtend }.",
				},
				trimStart: {
					type: "boolean",
					description:
						"For trimToPlayhead: true trims the clip's head to the playhead, false trims its tail.",
				},
				leftClipId: { type: "string", description: "Earlier clip, for roll." },
				rightClipId: { type: "string", description: "Later clip, for roll." },
				volume: {
					type: "number",
					description:
						"Clip fader for setVolume. 1 = unity, 0 = silent, up to 4 (+12 dB).",
				},
				pan: {
					type: "number",
					description:
						"Stereo pan for setPan. -1 = hard left, 0 = centre, 1 = hard right.",
				},
				name: { type: "string", description: "Compound clip name, for nest." },
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				clipId: { type: "string" },
				clipIds: { type: "array", items: { type: "string" } },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_edit_track",
		description:
			"Track-level operations: delete, rename, reorder, lock/unlock, hide/show, mute/unmute, solo, setVolume, setPan, and addAdjustmentLayer (an effect layer that grades the whole frame while it is on screen, whatever its track position). Pass `op` plus that op's fields. Returns { ok, op, trackId, ...opResult }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"delete",
						"rename",
						"reorder",
						"lock",
						"hide",
						"mute",
						"solo",
						"setVolume",
						"setPan",
						"addAdjustmentLayer",
					],
					description: "Which track edit to perform.",
				},
				trackId: { type: "string", description: "Target track." },
				name: { type: "string", description: "New name, for rename." },
				position: {
					type: "number",
					description: "Zero-based destination index, for reorder; 0 = front.",
				},
				enabled: {
					type: "boolean",
					description:
						"New state for the lock/hide/mute/solo toggles (true = lock/hide/mute/solo it).",
					default: true,
				},
				volume: {
					type: "number",
					description:
						"Track fader for setVolume. 1 = unity, up to 4 (+12 dB).",
				},
				pan: {
					type: "number",
					description:
						"Track pan for setPan. -1 = hard left, 0 = centre, 1 = hard right.",
				},
				start: {
					type: "number",
					description: "Adjustment layer start time in seconds.",
					default: 0,
				},
				duration: {
					type: "number",
					description:
						"Adjustment layer length in seconds (default: to the end of the timeline).",
				},
				effects: {
					type: "array",
					description:
						'Effects the adjustment layer applies to the whole frame, e.g. [{ "type": "brightness", "params": { "value": 0.1 } }].',
					items: {
						type: "object",
						properties: {
							type: { type: "string" },
							params: { type: "object", additionalProperties: true },
						},
						required: ["type"],
					},
				},
				opacity: {
					type: "number",
					description: "Adjustment layer strength, 0..1.",
					default: 1,
				},
				blendMode: {
					type: "string",
					description: "Adjustment layer blend mode.",
					default: "normal",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				trackId: { type: "string" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_text",
		description:
			"Restyle an EXISTING text clip: change its wording and every typography property. Uses the same argument names as editor_add_text (text, fontFamily, fontSize, color, fontWeight, textAlign, backgroundColor, maxWidth) and adds the rest of the Inspector's controls: fontStyle, textDecoration, verticalAlign, strokeColor/strokeWidth, shadowColor/shadowBlur/shadowOffsetX/shadowOffsetY, lineHeight, letterSpacing — plus bold/italic/underline shorthands. `runs` styles some words differently from the rest (REPLACES the clip's word styles; [] or null clears them; when only `text` changes, word styles follow their words where they can). Only the properties you pass change; everything else is preserved, so you can restyle across several calls. Pass backgroundColor: null to remove the box behind the text. For POSITION, scale, opacity, rotation, blend mode and 3D use editor_set_props; for entrance/exit animation use editor_set_transition or editor_animate_text. Returns { ok, clipId, applied[], text, style }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string", description: "The text clip to restyle." },
				text: { type: "string", description: "Replacement wording." },
				fontFamily: { type: "string" },
				fontSize: { type: "number", description: "px." },
				color: { type: "string", description: "CSS colour, e.g. #ffffff." },
				fontWeight: {
					type: ["number", "string"],
					description: '100..900, or "normal"/"bold".',
				},
				bold: {
					type: "boolean",
					description: "Shorthand for fontWeight 700 / 400.",
				},
				italic: { type: "boolean", description: "Shorthand for fontStyle." },
				underline: {
					type: "boolean",
					description: "Shorthand for textDecoration.",
				},
				fontStyle: { type: "string", enum: ["normal", "italic"] },
				textDecoration: {
					type: "string",
					enum: ["none", "underline", "line-through", "overline"],
				},
				textAlign: {
					type: "string",
					enum: ["left", "center", "right", "justify"],
				},
				verticalAlign: { type: "string", enum: ["top", "middle", "bottom"] },
				backgroundColor: {
					type: ["string", "null"],
					description: "Box colour behind the text. null removes it.",
				},
				strokeColor: { type: "string", description: "Outline colour." },
				strokeWidth: {
					type: "number",
					description: "Outline width in px (0 = none).",
				},
				shadowColor: { type: "string" },
				shadowBlur: { type: "number", description: "px." },
				shadowOffsetX: { type: "number", description: "px." },
				shadowOffsetY: { type: "number", description: "px." },
				lineHeight: {
					type: "number",
					description: "Multiplier of fontSize (1.2 = 120%).",
				},
				letterSpacing: { type: "number", description: "px, may be negative." },
				maxWidth: { type: "number", description: "Wrap width in px." },
				runs: { ...TEXT_RUNS_SCHEMA, type: ["array", "null"] },
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
				text: { type: "string" },
				style: { type: "object", additionalProperties: true },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_effects",
		description:
			'Set how a clip LOOKS, in one call: the filter chain, colour grading, a 3D LUT, chroma key and background removal. `effects` is the filter chain — brightness, contrast, saturation, hue, blur, sharpen, vignette, grain, temperature, tint, tonal, shadow, glow, motion-blur, radial-blur, chromatic-aberration — and REPLACES the clip\'s chain by default so retrying is safe (pass replaceEffects: false to append). Chain order matters and is the order you give. `colorWheels`, `curves` and `hsl` are the grading stages; `lut` takes the text of a .cube file or a URL to one. `chromaKey` keys out a colour; `backgroundRemoval` runs person segmentation and replaces the background with blur, a colour, an image, a video, or transparency. Everything here renders in both the preview and the exported video, and survives a save. The result reports `segmentationMethod` so you can tell a real ML matte ("mediapipe") from the low-accuracy fallback ("heuristic"). Returns { ok, clipId, applied[], effects[], backgroundRemoval, segmentationMethod }.',
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				effects: {
					type: "array",
					description:
						"Filter chain applied in order: [{ type, params, enabled? }]. Param names and ranges per type are in the template-authoring skill.",
					items: {
						type: "object",
						properties: {
							type: { type: "string", enum: [
								"brightness",
								"contrast",
								"saturation",
								"hue",
								"blur",
								"sharpen",
								"vignette",
								"grain",
								"temperature",
								"tint",
								"tonal",
								"chromaKey",
								"shadow",
								"glow",
								"motion-blur",
								"radial-blur",
								"chromatic-aberration",
							] },
							params: { type: "object", additionalProperties: true },
							enabled: {
								type: "boolean",
								description: "False keeps it in the chain but off.",
								default: true,
							},
						},
						required: ["type"],
					},
				},
				replaceEffects: {
					type: "boolean",
					description:
						"Replace the chain. False appends, which stacks duplicates if you retry.",
					default: true,
				},
				chromaKey: {
					type: "object",
					description:
						"Key out a background colour. Unset fields take the green-screen key below.",
					properties: {
						enabled: { type: "boolean" },
						keyColor: {
							type: ["string", "object"],
							description:
								'Hex like "#00ff00", or { r, g, b } in 0..1 or 0..255.',
							default: "#00ff00",
						},
						tolerance: {
							type: "number",
							description: "0..1. Higher keys more colours.",
							default: 0.3,
						},
						edgeSoftness: { type: "number", description: "0..1.", default: 0.1 },
						spillSuppression: { type: "number", description: "0..1.", default: 0.5 },
					},
				},
				colorWheels: {
					type: "object",
					description:
						"Lift/gamma/gain grading. { shadows: {r,g,b}, midtones: {r,g,b}, highlights: {r,g,b} } each -1..1, plus shadowsLift -1..1, midtonesGamma 0.1..4 (1 = neutral), highlightsGain 0..4 (1 = neutral).",
					additionalProperties: true,
				},
				curves: {
					type: "object",
					description:
						"Tone curves as control points in 0..1: { rgb: [{x,y},…], red: […], green: […], blue: […] }. Identity is [{x:0,y:0},{x:1,y:1}].",
					additionalProperties: true,
				},
				hsl: {
					type: "object",
					description:
						"Per-colour-range adjustment, 8 ranges each (red, orange, yellow, green, aqua, blue, purple, magenta): { hue: [-180..180 ×8], saturation: [-1..1 ×8], luminance: [-1..1 ×8] }.",
					additionalProperties: true,
				},
				lut: {
					type: ["object", "null"],
					description:
						"3D LUT: { cube: \"<.cube/.3dl text>\" } or { url }, plus intensity 0..1. null removes it. Prefer 33³; a 64³ cube is over 1MB.",
					properties: {
						cube: { type: "string" },
						url: { type: "string" },
						intensity: { type: "number", default: 1 },
					},
				},
				resetColorGrading: {
					type: "boolean",
					description: "Return wheels/curves/HSL to neutral and drop any LUT.",
				},
				backgroundRemoval: {
					type: "object",
					description:
						"Person segmentation plus background replacement. Enabled automatically when you pass any of these.",
					properties: {
						enabled: { type: "boolean" },
						mode: {
							type: "string",
							enum: ["blur", "color", "image", "video", "transparent"],
						},
						blurAmount: {
							type: "number",
							description: "px, 0..50, for mode blur.",
						},
						backgroundColor: { type: "string", description: "For mode color." },
						backgroundImageUrl: {
							type: "string",
							description: "For mode image.",
						},
						backgroundVideoUrl: {
							type: "string",
							description: "For mode video.",
						},
						edgeBlur: {
							type: "number",
							description: "Matte edge softening, 0..10.",
						},
						threshold: {
							type: "number",
							description: "Foreground confidence cutoff, 0..1.",
							default: 0.7,
						},
					},
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
				effects: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				backgroundRemoval: { type: "object", additionalProperties: true },
				segmentationMethod: { type: ["string", "null"] },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_mask",
		description:
			"Mask a clip so only part of it shows. `op`: add (rectangle, ellipse, polygon or freehand), update, delete, clear (all masks on a clip), list. Multiple masks on one clip UNION their coverage. All geometry is in 0..1 canvas fractions, so a mask stays put if the canvas is resized. feathering and expansion are in pixels (feathering softens the edge, expansion grows or shrinks the shape); opacity is 0..1; inverted hides the masked area instead of keeping it. Masks render in the preview and the exported video, survive a save, and each change is its own undo step. Returns { ok, op, maskId?, mask?, masks? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["add", "update", "delete", "clear", "list"],
					description: "Which mask operation to perform.",
				},
				clipId: {
					type: "string",
					description:
						"Target clip. Required for add and clear; optional for list (omit to list every mask in the project).",
				},
				maskId: {
					type: "string",
					description: "Target mask, for update and delete.",
				},
				shape: {
					type: "string",
					enum: ["rectangle", "ellipse", "polygon", "freehand"],
					description: "Shape to add.",
					default: "rectangle",
				},
				x: {
					type: "number",
					description: "Rectangle left edge, 0..1.",
					default: 0.25,
				},
				y: {
					type: "number",
					description: "Rectangle top edge, 0..1.",
					default: 0.25,
				},
				width: {
					type: "number",
					description: "Rectangle width, 0..1.",
					default: 0.5,
				},
				height: {
					type: "number",
					description: "Rectangle height, 0..1.",
					default: 0.5,
				},
				cornerRadius: {
					type: "number",
					description: "Rectangle corner rounding, 0..1.",
				},
				cx: {
					type: "number",
					description: "Ellipse centre X, 0..1.",
					default: 0.5,
				},
				cy: {
					type: "number",
					description: "Ellipse centre Y, 0..1.",
					default: 0.5,
				},
				rx: {
					type: "number",
					description: "Ellipse X radius, 0..1.",
					default: 0.25,
				},
				ry: {
					type: "number",
					description: "Ellipse Y radius, 0..1.",
					default: 0.25,
				},
				points: {
					type: "array",
					description:
						"Path for polygon/freehand shapes, and the new path on update. At least 3 points, each { x, y } in 0..1.",
					items: {
						type: "object",
						properties: { x: { type: "number" }, y: { type: "number" } },
						required: ["x", "y"],
					},
				},
				feathering: {
					type: "number",
					description: "Edge softness in px, 0..100 (0 = hard edge).",
				},
				expansion: {
					type: "number",
					description: "Grow (+) or shrink (-) the shape, in px, -100..100.",
				},
				opacity: { type: "number", description: "Mask strength, 0..1." },
				inverted: {
					type: "boolean",
					description: "True hides the masked area and keeps the rest.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				clipId: { type: "string" },
				maskId: { type: "string" },
				mask: { type: ["object", "null"], additionalProperties: true },
				masks: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_crop",
		description:
			"Crop a clip, or reframe it automatically. Pass x/y/width/height as fractions of the SOURCE frame (0,0 is the top-left; x+width and y+height must each be <= 1) — note this differs from editor_set_props, where x/y are a centre point. Pass reset: true to remove the crop. Pass autoReframe: true to analyse the clip for faces and generate animated crop keyframes that follow the subject into a new aspect ratio, which also resizes the project canvas to match — that path decodes the video and is SLOW, so it may return { status: 'running', jobId } to poll with mcp_job_status. It needs a video clip with loaded media. Its result includes `jittery`/`jitterScore`; if the track is jittery, retry with a higher `smoothing`. For crop that changes over time by hand, use editor_set_keyframes with crop.x/crop.y/crop.width/crop.height. Returns { ok, clipId, crop } or { ok, clipId, autoReframe, ratio, keyframeCount, jittery }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				x: {
					type: "number",
					description: "Left edge, 0..1 of the source frame.",
					default: 0,
				},
				y: {
					type: "number",
					description: "Top edge, 0..1 of the source frame.",
					default: 0,
				},
				width: {
					type: "number",
					description: "Width, 0..1 of the source frame.",
					default: 1,
				},
				height: {
					type: "number",
					description: "Height, 0..1 of the source frame.",
					default: 1,
				},
				reset: { type: "boolean", description: "Remove the crop entirely." },
				fillMode: {
					type: "string",
					enum: ["blur", "black"],
					description:
						"What fills the gap when the crop's aspect ratio doesn't match the canvas.",
				},
				autoReframe: {
					type: "boolean",
					description:
						"Analyse the clip and follow the subject into `ratio`. Slow; needs a video clip.",
				},
				ratio: {
					type: "string",
					enum: ["9:16", "1:1", "16:9", "4:5", "4:3"],
					description: "Target ratio for autoReframe.",
					default: "9:16",
				},
				trackingSpeed: {
					type: "number",
					description: "How fast the crop chases the subject, 0..1.",
					default: 0.5,
				},
				smoothing: {
					type: "number",
					description:
						"Damping applied to the crop path, 0..1. Raise to fix jitter.",
					default: 0.7,
				},
				padding: {
					type: "number",
					description: "Headroom kept around the subject, 0..1.",
					default: 0.1,
				},
				centerBias: {
					type: "number",
					description: "Pull toward frame centre, 0..1.",
					default: 0.3,
				},
				followSubject: {
					type: "boolean",
					description: "Track detected faces. False centre-crops instead.",
					default: true,
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				crop: { type: "object", additionalProperties: true },
				autoReframe: { type: "boolean" },
				ratio: { type: "string" },
				keyframeCount: { type: "number" },
				jittery: { type: "boolean" },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_audio",
		description:
			"Set how a CLIP sounds: level, pan, fades, a volume envelope, its EQ/compressor/reverb/delay/noise-reduction chain, and ducking under a voice track. `volume` is 0..4 (1 = unchanged, 4 is about +12dB); `pan` is -1 (hard left) to 1 (hard right). `effects` is the DSP chain, applied in the order given, and REPLACES the clip's chain by default so retrying is safe (pass replaceEffects: false to append). `ducking` automatically lowers this clip whenever a chosen track has speech — the usual case is a music bed ducking under narration — and needs `sourceTrackId`; it decodes that whole track, so it is SLOW and may return { status: 'running', jobId } to poll with mcp_job_status. All of this renders in both the preview and the exported video and survives a save. For TRACK-level volume/pan/mute/solo use editor_edit_track instead. Returns { ok, clipId, applied[], volume, pan, fade, effects[], automationPointCount, ducking }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				volume: {
					type: "number",
					description:
						"Clip level, 0..4. 1 is unchanged, 0 is silent, 4 is about +12dB.",
				},
				pan: {
					type: "number",
					description:
						"Stereo position, -1 = hard left, 0 = centre, 1 = hard right.",
				},
				fadeIn: {
					type: "number",
					description: "Fade-in length in seconds from the clip's start.",
				},
				fadeOut: {
					type: "number",
					description: "Fade-out length in seconds before the clip's end.",
				},
				effects: {
					type: "array",
					description:
						"DSP chain applied in order: [{ type, params, enabled? }]. Param names and ranges per type are in the template-authoring skill.",
					items: {
						type: "object",
						properties: {
							type: {
								type: "string",
								enum: ["eq", "compressor", "reverb", "delay", "noiseReduction"],
							},
							params: { type: "object", additionalProperties: true },
							enabled: {
								type: "boolean",
								description: "False keeps it in the chain but off.",
								default: true,
							},
						},
						required: ["type"],
					},
				},
				replaceEffects: {
					type: "boolean",
					description:
						"Replace the chain. False appends, which stacks duplicates if you retry.",
					default: true,
				},
				volumeAutomation: {
					type: ["array", "null"],
					description:
						"Volume envelope [{ time: s from the CLIP's start, value: 0..1 multiplier }]; null removes it. ducking writes this too and wins if both are set.",
					items: {
						type: "object",
						properties: { time: { type: "number" }, value: { type: "number" } },
						required: ["time", "value"],
					},
				},
				ducking: {
					type: ["object", "null", "boolean"],
					description:
						"Duck this clip under another track's speech. Requires sourceTrackId. Pass null or false to remove it. Slow: the trigger track is decoded and analysed.",
					properties: {
						enabled: { type: "boolean" },
						sourceTrackId: {
							type: "string",
							description:
								"The track whose speech triggers the duck — usually the narration or presenter track.",
						},
						threshold: {
							type: "number",
							description:
								"Speech detection level in dBFS, -80..0. Raise it if room tone triggers the duck.",
							default: -30,
						},
						reduction: {
							type: "number",
							description:
								"Fraction of the level removed while speech plays, 0..1 (0.7 ducks to 30%).",
							default: 0.7,
						},
						attack: {
							type: "number",
							description: "Seconds to duck down, 0..2.",
							default: 0.1,
						},
						release: {
							type: "number",
							description: "Seconds to come back up, 0..5.",
							default: 0.3,
						},
						holdTime: {
							type: "number",
							description:
								"Seconds of silence bridged between words, 0..5. Raise it if the bed pumps between phrases.",
							default: 0.2,
						},
					},
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				applied: { type: "array", items: { type: "string" } },
				volume: { type: "number" },
				pan: { type: "number" },
				fade: { type: ["object", "null"], additionalProperties: true },
				effects: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				automationPointCount: { type: "number" },
				ducking: { type: ["object", "null"], additionalProperties: true },
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_add_sound",
		description:
			"Browse the built-in royalty-free MUSIC and SOUND-EFFECTS catalog and drop a sound onto the timeline. Two ops. op:'list' searches the catalog and is how you discover what exists — the sounds are synthesized in the browser, so their ids cannot be guessed; filter by category (music|sfx|ambient|vocals|foley), subcategory (a music genre like cinematic/lofi/corporate, or an SFX category like whoosh/impacts/ui/transitions), mood, a free-text `search` over names and tags, and duration/BPM ranges. The reply carries the available facets, so one call is enough to narrow the next. op:'add' inserts a sound by `soundId` as an audio clip: it lands on a new audio track (or `trackId`) at `start`, the clip takes the sound's own length unless you pass `duration`, and `volume` (0..4, 1 = unchanged) sets its level — a music bed usually wants 0.2–0.4 under narration. The audio is uploaded, so a saved template plays it in any tab. Follow with editor_set_audio for fades or to duck it under a voice track. Returns { ok, op, ... } with the fields for that op.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["list", "add"] },
				category: {
					type: "string",
					enum: ["music", "sfx", "ambient", "vocals", "foley"],
					description: "list: narrow to one kind of sound.",
				},
				subcategory: {
					type: "string",
					description:
						"list: a music genre (electronic, cinematic, pop, rock, hip-hop, jazz, classical, ambient, lofi, corporate, upbeat, dramatic) or an SFX category (transitions, whoosh, impacts, ui, nature, human, mechanical, musical, cartoon, horror, sci-fi).",
				},
				mood: {
					type: ["array", "string"],
					items: { type: "string" },
					description:
						"list: happy, sad, energetic, calm, tense, romantic, inspiring, mysterious, playful, dark, bright, nostalgic. Matches a sound tagged with any of them.",
				},
				search: {
					type: "string",
					description: "list: free text matched against names and tags.",
				},
				minDuration: { type: "number", description: "list: seconds." },
				maxDuration: { type: "number", description: "list: seconds." },
				minBpm: { type: "number", description: "list: music tempo floor." },
				maxBpm: { type: "number", description: "list: music tempo ceiling." },
				limit: {
					type: "number",
					description: "list: how many to return (max 200).",
					default: 40,
				},
				soundId: {
					type: "string",
					description: "add: the catalog id from op:'list'.",
				},
				start: {
					type: "number",
					description: "add: timeline position in seconds.",
					default: 0,
				},
				duration: {
					type: "number",
					description:
						"add: clip length in seconds. Defaults to the sound's own length, which is what you want for an SFX hit.",
				},
				trackId: {
					type: "string",
					description:
						"add: an existing audio track. Omit to put it on a new one.",
				},
				volume: {
					type: "number",
					description:
						"add: clip level 0..4 (1 = unchanged). A music bed under speech usually sits at 0.2–0.4.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				count: { type: "number" },
				sounds: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				truncated: { type: "boolean" },
				facets: { type: "object", additionalProperties: true },
				soundId: { type: "string" },
				name: { type: "string" },
				durationSec: { type: "number" },
				mediaId: { type: "string" },
				url: { type: "string" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				volume: { type: "number" },
				nextStep: { type: "string" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_set_speed",
		description:
			"Retime a CLIP: a constant speed, reverse, a speed ramp, freeze frames, and pitch correction. `speed` is 0.1..20 where 1 is unchanged, 2 is twice as fast and 0.5 is half speed; changing it resizes the clip on the timeline (a 10s clip at 2x becomes 5s), and by default the clip's separate audio (if the media was split with editor_edit_clip separateAudio) is retimed with it. `keyframes` is a ramp — speed at points measured in seconds from the clip's start, interpolated with the given easing — which is what you want for a slow-motion moment inside a normal-speed clip. `freezeFrames` hold a single frame for a stretch, and the audio is held silent with it. `pitchCorrection` keeps voices sounding natural when slowed or sped up; turn it off for an intentional chipmunk or slow-mo-growl effect. Everything here renders in the preview and the exported video, applies to picture and sound together, and is a single undo step. Returns { ok, clipId, speed, reversed, duration, keyframes[], freezeFrames[], pitchCorrection, effectiveDuration }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				speed: {
					type: "number",
					description:
						"Constant playback rate, 0.1..20. 1 is unchanged. Resizes the clip on the timeline.",
				},
				reversed: {
					type: "boolean",
					description: "Play the clip backwards. Combines with speed.",
				},
				affectLinkedAudio: {
					type: "boolean",
					description:
						"Also retime the separate audio clip made from the same media, so picture and sound stay in sync. False retimes only this clip.",
					default: true,
				},
				keyframes: {
					type: ["array", "null"],
					description:
						"Speed ramp [{ time: s from the CLIP's start, speed, easing? }]. Replaces any existing ramp; null or [] removes it.",
					items: {
						type: "object",
						properties: {
							time: {
								type: "number",
								description: "Seconds from the clip's start.",
							},
							speed: {
								type: "number",
								description: "Rate at this point, 0.1..20.",
							},
							easing: {
								type: "string",
								enum: [
									"linear",
									"ease-in",
									"ease-out",
									"ease-in-out",
									"bounce",
									"elastic",
								],
								description: "How the rate travels to this point.",
								default: "ease-in-out",
							},
						},
						required: ["time", "speed"],
					},
				},
				freezeFrames: {
					type: ["array", "null"],
					description:
						"Frames to hold [{ time, duration }] in seconds from the clip's start, audio silent through each. Replaces existing freezes; null or [] removes them.",
					items: {
						type: "object",
						properties: {
							time: {
								type: "number",
								description: "Seconds from the clip's start.",
							},
							duration: {
								type: "number",
								description: "How long to hold, in seconds.",
							},
						},
						required: ["time", "duration"],
					},
				},
				pitchCorrection: {
					type: "boolean",
					description:
						"Keep the original pitch when retiming, so speech sounds natural. False lets pitch follow speed.",
					default: true,
				},
			},
			required: ["clipId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clipId: { type: "string" },
				speed: { type: "number" },
				reversed: { type: "boolean" },
				duration: { type: "number" },
				keyframes: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				freezeFrames: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				pitchCorrection: { type: "boolean" },
				effectiveDuration: {
					type: "number",
					description:
						"How long the clip actually plays for once its ramp and freezes are integrated. Equals duration when the speed is constant.",
				},
			},
			required: ["ok", "clipId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_auto_edit",
		description:
			"Automatic editing passes over a clip. `analyzeSilence` reports the silent stretches in a clip without changing anything — call it first if you want to show the user what would be cut. `cutSilence` removes them and closes the gaps, which is the usual way to tighten a talking-head take. `analyzeBeats` finds the tempo and beat positions of a music clip and puts markers on the timeline (they survive a save, and later calls can reuse them). `splitOnBeats` cuts the clips on a chosen track at every Nth downbeat, for a montage that changes shot on the beat. `syncToBeats` retimes a set of clips so each one lands on a beat. All of these decode audio, so they are SLOW and may return { status: 'running', jobId } to poll with mcp_job_status; each is a single undo step. Note that cutSilence and splitOnBeats change the timeline structure, so clip ids from an earlier editor_state may no longer exist afterwards — re-read the state before addressing clips by id. Returns { ok, op, ... } with the fields for that op.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"analyzeSilence",
						"cutSilence",
						"analyzeBeats",
						"splitOnBeats",
						"syncToBeats",
					],
				},
				clipId: {
					type: "string",
					description:
						"For analyzeSilence/cutSilence, the clip to tighten. For analyzeBeats, the music or narration clip to analyse.",
				},
				threshold: {
					type: "number",
					description:
						"Silence: level in dBFS below which audio counts as silent, -80..0. Raise it toward 0 to cut more aggressively.",
					default: -40,
				},
				minSilenceDuration: {
					type: "number",
					description:
						"Silence: shortest gap worth cutting, in seconds. Below about 0.3 the result sounds clipped.",
					default: 0.5,
				},
				paddingBefore: {
					type: "number",
					description:
						"Silence: seconds of the gap left in before each cut, so words aren't clipped at the head.",
					default: 0.1,
				},
				paddingAfter: {
					type: "number",
					description:
						"Silence: seconds left in after each cut, so breaths aren't clipped at the tail.",
					default: 0.1,
				},
				bpm: {
					type: "number",
					description:
						"analyzeBeats: skip detection and lay markers on a fixed tempo instead. Use it when you already know the track's BPM, or when detection returned a low confidence.",
				},
				trackId: {
					type: "string",
					description:
						"splitOnBeats: the track whose clips get cut. Usually the video track, with the beats coming from a music clip on another track.",
				},
				beatsPerCut: {
					type: "number",
					description:
						"splitOnBeats: cut every Nth downbeat, 1..64 (4 is once a bar in 4/4).",
					default: 4,
				},
				clipIds: {
					type: "array",
					items: { type: "string" },
					description:
						"syncToBeats: the clips to lay onto beats, in the order they should appear.",
				},
				syncMode: {
					type: "string",
					enum: ["smart", "one-per-beat", "preserve-duration"],
					description:
						"syncToBeats: 'one-per-beat' gives every clip one beat; 'preserve-duration' only moves each start onto a beat; 'smart' fits the clips across the beats.",
					default: "smart",
				},
				beatSubdivision: {
					type: "number",
					enum: [1, 2, 4],
					description:
						"syncToBeats: 1 = every beat, 2 = every other, 4 = once a bar.",
					default: 1,
				},
				offsetMs: {
					type: "number",
					description:
						"syncToBeats: shift every cut by this many milliseconds. Negative lands slightly ahead of the beat, which usually reads as tighter.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				silentRegions: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				totalSilenceDuration: { type: "number" },
				removedDuration: { type: "number" },
				cutCount: { type: "number" },
				bpm: { type: "number" },
				confidence: {
					type: "number",
					description:
						"0..1. Below about 0.5 the tempo is a guess — pass an explicit bpm instead of trusting it.",
				},
				beatCount: { type: "number" },
				downbeatCount: { type: "number" },
				splitCount: { type: "number" },
				syncedClips: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_track_motion",
		description:
			"Track a moving object in a video clip, then pin another clip (text, shape, logo, blur) to it so it follows. op track analyses the clip: give a rectangle around the object in SOURCE PIXELS of the video, not canvas fractions (editor_get_clip has the media's width/height), over visible detail. algorithm face suits a face. Tracking decodes every frame, so it returns a running job to poll with mcp_job_status; maxSeconds bounds the cost. op attach pins elementId to a finished track; list reports tracks with average confidence (below ~0.5 the path drifted); detach unpins. Tracks are saved with the project. Returns { ok, op, ... }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: ["track", "attach", "detach", "list"],
					description:
						"track analyses the clip; attach pins a clip to the result.",
					default: "track",
				},
				clipId: {
					type: "string",
					description:
						"track/list: the VIDEO clip to analyse. Must be a video; images and audio have no motion to follow.",
				},
				x: {
					type: "number",
					description:
						"track: left edge of the region to follow, in source pixels.",
				},
				y: {
					type: "number",
					description:
						"track: top edge of the region to follow, in source pixels.",
				},
				width: {
					type: "number",
					description:
						"track: region width in source pixels. Under about 24px there is rarely enough detail to track; a box snug around the object works better than a loose one.",
				},
				height: {
					type: "number",
					description: "track: region height in source pixels.",
				},
				algorithm: {
					type: "string",
					enum: ["opticalFlow", "face"],
					description:
						"\"face\" re-detects the face every frame, so it cannot drift and survives the subject turning away and back.",
					default: "opticalFlow",
				},
				startFrame: {
					type: "number",
					description:
						"track: first frame to analyse, counted from the clip's in-point.",
					default: 0,
				},
				maxSeconds: {
					type: "number",
					description:
						"track: how much of the clip to analyse, in seconds. Every frame is decoded, so this is the main cost control.",
					default: 10,
				},
				smoothing: {
					type: "number",
					description:
						"track: moving-average radius in frames for the finished path, max 30. 2-4 removes jitter without visibly lagging.",
					default: 0,
				},
				confidenceThreshold: {
					type: "number",
					description:
						"track: 0..1. Frames scoring below it are reported in lostFrames; it does not change the path.",
					default: 0.7,
				},
				trackId: {
					type: "string",
					description:
						"attach: which track to pin to. Defaults to the newest track on the clip.",
				},
				elementId: {
					type: "string",
					description:
						"attach/detach: the clip id to pin to the track (or unpin). This is the clip that will follow the object.",
				},
				offsetX: {
					type: "number",
					description:
						"attach: pixels to the right of the tracked point, e.g. to sit a label beside the object.",
					default: 0,
				},
				offsetY: {
					type: "number",
					description: "attach: pixels below the tracked point.",
				},
				applyScale: {
					type: "boolean",
					description:
						"attach: the pinned clip grows and shrinks as the object moves toward or away from camera.",
					default: true,
				},
				applyRotation: {
					type: "boolean",
					description: "attach: the pinned clip turns with the object.",
					default: true,
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				trackId: { type: "string" },
				clipId: { type: "string" },
				algorithm: { type: "string" },
				keyframeCount: { type: "number" },
				startFrame: { type: "number" },
				endFrame: { type: "number" },
				frameRate: { type: "number" },
				averageConfidence: {
					type: "number",
					description:
						"0..1, the mean over analysed frames. Below about 0.5 the path drifted and is not worth attaching to.",
				},
				lostFrames: {
					type: "array",
					items: { type: "number" },
					description: "Frames that scored below confidenceThreshold.",
				},
				reseeds: {
					type: "number",
					description:
						"How many times features had to be re-picked. A high count on a short clip means difficult footage.",
				},
				tracks: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				elementId: { type: "string" },
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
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
				fill: { type: "string", description: "CSS colour, e.g. #3b82f6." },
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
			"Read, write and edit the caption track as SRT. `export` returns the SRT text for the whole project, which is what to use when the user asks for a transcript or a subtitle file. `import` replaces every cue from SRT text — one undo step, and it creates a captions track if there isn't one. `list` returns the cues with their ids and times so you can address them. `update` edits one cue's wording, timing or styling; `updateGroup` applies the same change to every cue in the same caption block, which is what you want for restyling a whole caption rather than one chunk. `remove` drops one cue, `clear` drops them all. `stylePreset` restyles every cue at once — call `listStylePresets` for the available names. To CREATE captions from scratch use editor_add_captions (you supply the words) or editor_captions_from_audio (transcribes a clip). Returns { ok, op, ... }.",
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
						"remove",
						"clear",
						"stylePreset",
						"listStylePresets",
					],
				},
				srt: { type: "string", description: "import: the SRT file's text." },
				subtitleId: {
					type: "string",
					description: "update/updateGroup/remove: the cue to act on.",
				},
				text: { type: "string", description: "update: replacement wording." },
				startTime: { type: "number", description: "update: seconds." },
				endTime: { type: "number", description: "update: seconds." },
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
			"Put labelled markers on the timeline, and read them back. Markers are how you record structure — a chapter, a beat you want to cut on, the moment a claim is made — so you can describe the edit to the user by name and place later edits against real times. They are saved with the project and shown on the timeline ruler. Note editor_auto_edit { op: 'analyzeBeats' } also writes markers, so `list` is a good way to see what the beat pass found. Returns { ok, op, markerId, ... } or { ok, op, markers[] }.",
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
	{
		name: "editor_generate_image",
		description:
			"Generate stills from a text prompt (same flow as the editor Generate Image window). Qwen-Image draws them on a ComfyUI box and the job waits for one; nothing is drawn in the browser tab, and a plan without AI generation is refused once its free credits are spent. It draws from the prompt alone: to change a picture you already have, use editor_compose_image with that picture in images. The nudity check (Marqo NSFW 384) gates every keeper before upload and child-related prompts are rejected. Keepers land in this MCP account's My Files; pass projectId only to also file a project copy. Use a kept url as startFrameUrl / endFrameUrl on avatar_expand_clip, or walk it with editor_animate_scene. Returns { kept:[{ mediaId, url, face, body, nsfw, storage }], discarded:[{ reason }] }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				prompt: {
					type: "string",
					description:
						"What to draw.",
				},
				provider: {
					type: "string",
					enum: ["chrome", "comfy", ...ACCOUNT_PROVIDER_IDS],
					description:
						"Leave this out for our engine (comfy; chrome is read as comfy). heygen or higgsfield runs it in the person's own AI account, only when they asked for it by name: needs model, costs no credits, the file lands in the library. See ai_account.",
				},
				model: ACCOUNT_MODEL_ARG,
				input: ACCOUNT_INPUT_ARG,
				count: {
					type: "number",
					description:
						"How many stills, cap 16. Comfy runs them one after another.",
					default: 1,
				},
				style: {
					type: "string",
					description: "Art style appended to the prompt.",
				},
				shape: {
					type: "string",
					enum: ["portrait", "square", "landscape"],
					description:
						"Aspect. Comfy maps to a Qwen-Image size (portrait 768×1344, square 1024, landscape 1344×768).",
				},
				referenceImage: {
					type: "string",
					description:
						"URL of a face/body reference. Keepers must match (AuraFace cosine). First good face is the reference if omitted.",
				},
				saveToLibrary: {
					type: "boolean",
					description:
						"Optional. true also files keepers in your library. Omit to keep the still in My Files only (the Generate Image window Save-to picker copies it from there).",
				},
				folderId: {
					type: "string",
					description:
						"Optional library folder, with saveToLibrary. Omit to create-or-reuse a folder named Generated.",
				},
				minFaceSimilarity: {
					type: "number",
					description: "Face cosine floor vs the reference.",
					default: 0.4,
				},
				minBodySimilarity: {
					type: "number",
					description: "Looser body/histogram floor.",
					default: 0.25,
				},
				requireFace: {
					type: "boolean",
					description: "Discard images with no detectable face.",
					default: true,
				},
				seed: { type: "number", description: "1 to 4294967295. Omit for a new random one; the same seed and inputs repeat a result. With count, each next still takes the next seed." },
				removeBackground: {
					type: "boolean",
					description:
						"Save a transparent PNG of the subject: a person, or anything on a plain backdrop. Not one object out of a group.",
				},
				add: {
					type: "boolean",
					description:
						"Add the image to the timeline; false leaves it in the media library only.",
					default: true,
				},
				start: { type: "number", description: "Seconds.", default: 0 },
				duration: { type: "number", description: "Seconds.", default: 5 },
				trackId: {
					type: "string",
					description: "Defaults to a new image track.",
				},
				x: { type: "number", description: "Centre X, 0..1.", default: 0.5 },
				y: { type: "number", description: "Centre Y, 0..1.", default: 0.5 },
				scale: {
					type: "number",
					description: "Transform multiplier.",
					default: 1,
				},
				opacity: { type: "number", description: "0..1." },
				fit: {
					type: "string",
					enum: ["cover", "contain", "fill", "none"],
					description: "How the image fills the frame.",
					default: "cover",
				},
			},
			required: ["prompt"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				mode: { type: "string", enum: ["txt2img"] },
				provider: { type: "string" },
				mediaId: { type: "string" },
				url: { type: "string" },
				added: { type: "boolean" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				seed: { type: "number" },
				note: { type: "string" },
				projectId: { type: "string" },
				folderId: { type: ["string", "null"] },
				kept: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				discarded: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_compose_image",
		description:
			"Compose one still from 1–6 source photos plus a prompt on the cloud worker (needs comfy_image_edit=pass). Say what each picture becomes, e.g. the person from Picture 1 holding the bottle from Picture 2. backgroundImage makes that photo the canvas; images are added onto it. keepScene (default) edits the person at the photo's size; a sit / lie / stand-up change is refused only with keepScene:false (nextStep editor_add_object3d action lie / sit / stand). A new camera angle still runs and stamps composePoseRisk. Nudity-checked keepers land in this MCP account's My Files. Long-running. Returns { ok, url, width, height, kept, discarded, nextStep? }. Read action-editor://skills/ai-content",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				editModel: {
					type: "string",
					enum: ["klein", "qwen-edit-2511"],
					default: "klein",
					description: "klein: FLUX.2 klein 4B, fast, holds the body best. qwen-edit-2511: Qwen Image Edit 2511, follows long edit instructions and text. Frame extend stays on klein.",
				},
				prompt: {
					type: "string",
					description:
						"What the composed still should look like. Refer to Picture 1 / Picture 2 / Picture 3 when you mean a specific reference.",
				},
				images: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					maxItems: 6,
					description:
						"http(s) source photos. People and objects are pulled from these. First image is Picture 1. With backgroundImage set, these are added onto that photo and are not the canvas.",
				},
				backgroundImage: {
					type: "string",
					description:
						"Optional http(s) photo that is the canvas. Its own pixel size is the result. Also pass width and height to reframe it. Do not also put this URL in images.",
				},
				width: {
					type: "number",
					description:
						"Output width px (256–1536, snapped to 16), paired with height; oversized pairs scale down. Omitted: Picture 1's size under keepScene, else 768.",
				},
				height: {
					type: "number",
					description:
						"Output height px (256–1536, snapped to 16). Omitted: Picture 1's size under keepScene, else 1024.",
				},
				saveToLibrary: {
					type: "boolean",
					description:
						"Optional. true also files the keeper in your library. Omit to keep the still in My Files only.",
				},
				folderId: {
					type: "string",
					description:
						"Optional library folder, with saveToLibrary. Omit to create-or-reuse a folder named Generated.",
				},
				skipComposeBodyLock: {
					type: "boolean",
					description:
						"Skip the 'copy that exact silhouette' lock (auto-set for sit / lie / stand-up prompts). Physique then rides in the prompt; use cfg 4 / 20 steps.",
				},
				forceCompose: {
					type: "boolean",
					description:
						"Run Qwen even on a sit / lie / stand-up prompt, which is otherwise refused. Mesh path: editor_add_object3d action lie (or sit / stand), then compose.",
					default: false,
				},
				requireFace: {
					type: "boolean",
					description:
						"Discard keepers with no face. Default true, but only a keepScene:false edit checks. Pass false after posing a mesh: a recumbent render often fails the detector.",
				},
				cfg: {
					type: "number",
					description:
						"Ignored. Compose is FLUX.2 klein 4B distilled, which always runs CFG 1.",
				},
				seed: { type: "number", description: "1 to 4294967295. Omit for a new random one; the same seed and inputs repeat a result." },
				steps: {
					type: "number",
					description:
						"Sampler steps. Default 4; capped at 8 (klein is a 4-step distilled model).",
				},
				denoise: {
					type: "number",
					description:
						"Ignored. klein draws a fresh latent and holds Picture 1 through its reference latent.",
				},
				skipLightning: {
					type: "boolean",
					description:
						"Ignored. Kept for old callers; klein has no Lightning LoRA.",
				},
				negativePrompt: {
					type: "string",
					description:
						"Replaces the graph negative. Do not put skinny/slim/idealized proportions — those pull bodies toward average.",
				},
				keepScene: {
					type: "boolean",
					description:
						"true = edit the person at the photo's own size, then outpaint an edge or redraw the background. false = one full-frame edit. Default: true for one photo or a backgroundImage, false for two or more photos (both people drawn into one scene).",
				},
				removeBackground: {
					type: "boolean",
					description:
						"Save a transparent PNG of the subject (a person, or anything on a plain backdrop), not one prop out of a group. A failed matte keeps the opaque still.",
					default: false,
				},
			},
			required: ["prompt", "images"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				mode: { type: "string", enum: ["compose"] },
				provider: { type: "string" },
				url: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				projectId: { type: "string" },
				folderId: { type: ["string", "null"] },
				kept: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				discarded: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_compare_media",
		description:
			"Score image URLs against a reference (or the first image with a face): AuraFace face cosine plus a histogram body score. A 3090; with no GPU box, your tab or the cloud editor (then a job: poll mcp_job_status). Same keep/discard rules as editor_generate_image. Uploads and deletes nothing. Returns { kept, discarded }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				images: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					description: "http(s) image URLs to score.",
				},
				referenceImage: {
					type: "string",
					description:
						"Optional reference face/body URL. First good face is used if omitted.",
				},
				minFaceSimilarity: { type: "number" },
				minBodySimilarity: { type: "number" },
				requireFace: { type: "boolean" },
			},
			required: ["images"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				kept: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				discarded: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["ok", "kept", "discarded"],
			additionalProperties: true,
		}),
		async handler(args, ctx) {
			const images = Array.isArray(args.images)
				? args.images.filter(
						(u): u is string => typeof u === "string" && u.trim() !== "",
					)
				: [];
			if (images.length === 0) {
				throw new McpToolError("images must be a non-empty array of URLs", 400);
			}
			const payload = {
				images,
				referenceImage:
					typeof args.referenceImage === "string"
						? args.referenceImage
						: undefined,
				minFaceSimilarity: args.minFaceSimilarity,
				minBodySimilarity: args.minBodySimilarity,
				requireFace: args.requireFace,
			};
			const { pickIdleControlBox, postMachineControl } = await import("@/lib/fleet/ops");
			// "This device first" (Settings → AI Models, Describe, ask and
			// compare): a desktop of the user's that can hold the face models
			// takes the compare through the relay before any GPU box is asked.
			const { dispatchBrowserJob, userBrowserAiPreference, userTabCanRun } = await import("../relay");
			const { parseThreeWay } = await import("../where-work-runs");
			const deviceFirst =
				parseThreeWay(await userBrowserAiPreference(ctx.userId, "understandInBrowser").catch(() => undefined)) ===
					"browser-first" && (await userTabCanRun(ctx.userId, "editor_compare_media").catch(() => false));
			let box: Awaited<ReturnType<typeof pickIdleControlBox>> | null = null;
			if (!deviceFirst) {
				// Only a box with a face recognition model scores faces; a 3060
				// editor box would answer every still "no-face". Faces are told
				// apart by AuraFace v1 alone: the Salad vision image bakes it, a
				// Comfy box fetches it, and either reports it from its heartbeat
				// as face_compare once the file is on disk.
				try {
					box = await pickIdleControlBox({ needFeature: "face_compare" });
				} catch {
					box = null;
				}
			}
			if (box) {
				try {
					return await postMachineControl(
						box.instanceId,
						"/control/compare",
						payload,
						120_000,
					);
				} catch (e) {
					const msg = e instanceof Error ? e.message : "compare failed";
					throw new McpToolError(msg, 503);
				}
			}
			// No GPU box, or this device first: the same scores from the user's tab
			// or the cloud editor's Chrome (lib/mcp/understand-route.ts,
			// lib/fleet/editor-vision-fallback.ts).
			return dispatchBrowserJob({
				userId: ctx.userId,
				tool: "editor_compare_media",
				args: { ...payload, __trial: true },
				idleTimeoutMs: 6 * 60_000,
				hardCapMs: 8 * 60_000,
				handoff: true,
			});
		},
	},
	{
		name: "editor_animate_image",
		description:
			"Turn a still image into a short moving clip in the connected browser tab, and add it to the timeline (add:false leaves it in the media library). Point `image` at a mediaId in this project (from editor_generate_image or editor_set_project op:'listMedia') or a URL. READ THE RETURNED `mode` BEFORE YOU DESCRIBE THE RESULT: 'geometric' means the tab drew a camera move over the still (the move motionPrompt names, or a parallax drift), with no model: it is real video but it does not invent content, and the returned `note` says so in words you can pass on. provider comfy (auto on an AI-generation plan) runs Wan I2V on a box, which generates motion; chrome draws the camera move in this tab. Keep it short — cost is per frame, so 2s at 12fps is the sweet spot and 6s is the cap. SLOW: returns a RunningJobHandle to poll with mcp_job_status. Returns { ok, mode, note, mediaId, url, added, clipId?, durationSec, fps, frames }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				videoModel: {
					type: "string",
					enum: ["wan-14b", "wan-5b"],
					default: "wan-14b",
					description: "wan-14b: Wan 2.2 A14B. wan-5b: Wan 2.2 TI2V 5B, faster and lighter, 24 fps, 5 s at most, no endImage. Speech always uses S2V 14B.",
				},
				image: {
					type: "string",
					description:
						"The still to animate: a mediaId in this project, or an http(s) URL.",
				},
				motionPrompt: {
					type: "string",
					description:
						"Only a camera move ('slow pan right', 'zoom in slowly', 'push in', 'Ken Burns'): the tab draws it, smooth and with no model, and strengthX/strengthY are unused. Anything else in the tab is a parallax drift; generated motion needs provider comfy.",
				},
				provider: {
					type: "string",
					enum: ["chrome", "comfy", ...ACCOUNT_PROVIDER_IDS],
					description:
						"Omit for auto (Comfy on an AI plan, else the tab). heygen or higgsfield: the person's own AI account, as on editor_generate_image (image must be an https URL).",
				},
				model: ACCOUNT_MODEL_ARG,
				input: ACCOUNT_INPUT_ARG,
				durationSec: {
					type: "number",
					description: "1..6. Every extra second is more frames to render. On the person's Hugging Face (Where work runs): 5..60, in 5 s pieces.",
					default: 2,
				},
				resolution: {
					type: "string",
					enum: ["480p", "720p"],
					description: "The person's Hugging Face only: 720p takes about 2.5 times the GPU minutes of 480p (the default).",
				},
				seed: { type: "number", description: "Generated motion only. 1 to 4294967295. Omit for a new random one; the same seed and inputs repeat a result." },
				fps: { type: "number", description: "8..30.", default: 12 },
				strengthX: {
					type: "number",
					description:
						"Tab only: horizontal drift in px (12 if omitted); a value of 1 or less is scaled by 48.",
				},
				strengthY: {
					type: "number",
					description:
						"Tab only: vertical drift in px (8 if omitted); a value of 1 or less is scaled by 48.",
				},
				add: {
					type: "boolean",
					description: "Add to the timeline.",
					default: true,
				},
				start: { type: "number", description: "Seconds.", default: 0 },
				trackId: {
					type: "string",
					description: "Defaults to a new video track.",
				},
				x: { type: "number", description: "Centre X, 0..1.", default: 0.5 },
				y: { type: "number", description: "Centre Y, 0..1.", default: 0.5 },
				scale: {
					type: "number",
					description: "Transform multiplier.",
					default: 1,
				},
				opacity: { type: "number", description: "0..1." },
				fit: {
					type: "string",
					enum: ["cover", "contain", "fill", "none"],
					description: "How the clip fills the frame.",
					default: "cover",
				},
			},
			required: ["image"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				mode: {
					description:
						"Which engine ran in the tab. 'geometric' is a camera move over the still, not generated motion.",
					type: "string",
					enum: ["geometric"],
				},
				note: { type: "string" },
				mediaId: { type: "string" },
				url: { type: "string" },
				added: { type: "boolean" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				durationSec: { type: "number" },
				fps: { type: "number" },
				frames: { type: "number" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "mode", "mediaId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_generate_portrait",
		description:
			"Make a talking-head clip from one photo and a script, in the connected browser tab: Kokoro speaks the script, then the face is animated to it, and the clip is added to the timeline (add:false leaves it in the media library). `image` is a mediaId in this project or a URL — a front-facing head-and-shoulders photo works, a group shot or a profile does not. Clip length is set by how long the speech takes, not by you. READ THE RETURNED `mode`: 'neural' is the JoyVASA + LivePortrait path; 'lite' means only the mouth moves, driven by the audio envelope, because those models are not published on this deployment — the returned `note` phrases the difference for the user. Pick the voice with ai_list_voices (voiceId), including a clone from ai_create_cloned_voice. LOCAL WebGPU talking-portrait — for Wan S2V on the worker use editor_animate_scene / editor_ai_scene. SLOW: returns a RunningJobHandle to poll with mcp_job_status. Returns { ok, mode, note, quality, mediaId, url, added, clipId?, durationSec, width, height }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				image: {
					type: "string",
					description:
						"The portrait: a mediaId in this project, or an http(s) URL. Front-facing, one face, eyes visible.",
				},
				script: {
					type: "string",
					description:
						"What they say. Keep it to a few sentences — the clip is as long as the speech.",
				},
				voiceId: {
					type: "string",
					description:
						"A voice from ai_list_voices (Kokoro id, or 'clone:{uuid}'). Defaults to the built-in narrator.",
				},
				quality: {
					type: "string",
					enum: ["preview", "quality"],
					description:
						"quality (512px, the default: every portrait is a talking clip) or preview (256px, faster; opt in for a throwaway check).",
					default: "quality",
				},
				fps: {
					type: "number",
					description:
						"8, 12, 15, or 24 match the inspector; 8–30 is accepted.",
					default: 12,
				},
				speed: {
					type: "number",
					description: "Speaking rate 0.5–2.",
					default: 1,
				},
				exaggeration: {
					type: "number",
					description:
						"Clone expressiveness 0–1.5. Applied when voiceId is a Chatterbox clone.",
				},
				add: {
					type: "boolean",
					description: "Add to the timeline.",
					default: true,
				},
				start: { type: "number", description: "Seconds.", default: 0 },
				trackId: {
					type: "string",
					description: "Defaults to a new video track.",
				},
				x: { type: "number", description: "Centre X, 0..1.", default: 0.5 },
				y: { type: "number", description: "Centre Y, 0..1.", default: 0.5 },
				scale: {
					type: "number",
					description: "Transform multiplier.",
					default: 1,
				},
				opacity: { type: "number", description: "0..1." },
				fit: {
					type: "string",
					enum: ["cover", "contain", "fill", "none"],
					description: "How the clip fills the frame.",
					default: "cover",
				},
			},
			required: ["image", "script"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				mode: {
					description:
						"'lite' animates only the mouth from the audio envelope; 'neural' is the full JoyVASA + LivePortrait render.",
					type: "string",
					enum: ["neural", "lite"],
				},
				note: { type: "string" },
				mediaId: { type: "string" },
				url: { type: "string" },
				added: { type: "boolean" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				start: { type: "number" },
				duration: { type: "number" },
				durationSec: { type: "number" },
				quality: { type: "string" },
				fps: { type: "number" },
				width: { type: "number" },
				height: { type: "number" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "mode", "mediaId"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_generate_mesh",
		description:
			"Turn a still into a rigged 3D character GLB on the cloud worker: TRELLIS mesh, Real-ESRGAN texture, a Mixamo rig, and face morphs on the mouth: speech (aa/ih/ou/ee/oh + jawOpen) plus idle blinks, look, brows and smile when MediaPipe finds the face. For library avatars, not products (packshots: editor_generate_product_mesh / object_generate_mesh). Pass avatarId or name so the server files the GLB on that avatar even if this tab closes. ~5–15 min on a 24GB box; worker-only, poll mcp_job_status. Next: editor_add_presenter with avatarCustomGlbUrl and mode:'avatar'. Returns { ok, glbUrl, avatarId?, visemeMorphs, faceMorphs, rigged, animations }. Read action-editor://skills/template-authoring",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				image: {
					type: "string",
					description: "A mediaId in this project, or an http(s) URL.",
				},
				add: {
					type: "boolean",
					description:
						"Unused on the local tab; the worker returns the GLB URL.",
				},
				avatarId: {
					type: "string",
					description:
						"Library avatar to attach the finished character GLB to. Saved when the worker finishes, even if this session is gone.",
				},
				name: {
					type: "string",
					description:
						"Create a new avatar with this name and attach the GLB when the job finishes. Ignored when avatarId is set.",
				},
			},
			required: ["image"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				glbUrl: { type: "string" },
				url: { type: "string" },
				mediaId: { type: "string" },
				avatarId: { type: "string" },
				avatarName: { type: "string" },
				objectId: { type: "string" },
				objectName: { type: "string" },
				visemeMorphs: {
					type: "array",
					items: { type: "string" },
					description:
						"Speech vowel morphs present (aa/ih/ou/ee/oh). Empty if the face was missed.",
				},
				faceMorphs: {
					type: "array",
					items: { type: "string" },
					description:
						"All baked facial morphs (speech + jawOpen + blink/look/brow/smile when those regions were found).",
				},
				rigged: {
					type: "boolean",
					description: "True when Mixamo-named bones are on the GLB.",
				},
				animations: {
					type: "array",
					items: { type: "string" },
					description: "Clip names (idle/walk when present).",
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_generate_product_mesh",
		description:
			"Turn a product still into a textured packshot GLB on the cloud worker: Real-ESRGAN 4× (or 2×) the source still when it is under 1536px on the long side, a plain-backdrop cutout (a busy photo is redrawn on a plain backdrop first), then TRELLIS (256³ mesh, vertex colours baked to a 2048 base-colour atlas, no metal/roughness maps). Already-sharp stills skip the upscale. No Mixamo, no face morphs, no walk cycle. Pass `image` plus `objectId` (existing) or `name` (create). Set `clearGlass` for bottles/jars/clamshells — that runs a locked klein compose opaque stand-in first (cylinder + label, not real glass), then the same upscale. Set `watertight` to cap small cracks with new faces; a missing back is closed later by the solidify pass (guesses unseen sides). Refuses until comfy_trellis is downloaded (and comfy_image_edit when clearGlass). Next: editor_add_object3d. Worker-only; poll with mcp_job_status.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				image: {
					type: "string",
					description: "A mediaId in this project, or an http(s) URL.",
				},
				objectId: {
					type: "string",
					description:
						"Object to attach the finished packshot to. Saved when the worker finishes, even if this session is gone.",
				},
				name: {
					type: "string",
					description:
						"Create a new object with this name and attach the GLB when the job finishes. Ignored when objectId is set.",
				},
				clearGlass: {
					type: "boolean",
					description:
						"Tick only for clear or see-through packaging. Recovers a frosted silhouette plus label, not real refraction.",
				},
				watertight: {
					type: "boolean",
					description:
						"Tick to close remaining holes after remesh by stretching new faces across gaps. Guesses unseen sides — the back and underside can look smeared.",
				},
			},
			required: ["image"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				glbUrl: { type: "string" },
				url: { type: "string" },
				objectId: { type: "string" },
				objectName: { type: "string" },
				glassStandIn: { type: "boolean" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_replay_generation",
		description:
			"Replay a finished Clore Comfy image or video at a new resolution or aspect ratio, using the seed and the other inputs stored on that result. Pass one of jobId, segmentId, or mediaId, plus a new canvas: width+height, video ratio 16:9|9:16|1:1, or image shape portrait|square|landscape. This is not Regenerate — normal generate and regenerate still vary. Same seed at a new size is a new sample, not a scaled copy; pixel-perfect enlarge stays editor_upscale_video. Wan stays inside 832×480. The default scheduler adds noise every step, so a replay matches the take rather than the exact pixels. Jobs finished before seeds were stored cannot be replayed. Poll mcp_job_status with the returned jobId.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				jobId: {
					type: "string",
					description: "mcp_jobs id of the original Comfy generation.",
				},
				segmentId: {
					type: "string",
					description: "avatar_generation_segments id of a scene take.",
				},
				mediaId: {
					type: "string",
					description:
						"library_items id whose source_meta has a generation recipe.",
				},
				width: {
					type: "number",
					description: "New width in pixels. Pass with height.",
				},
				height: {
					type: "number",
					description: "New height in pixels. Pass with width.",
				},
				ratio: {
					type: "string",
					enum: ["16:9", "9:16", "1:1"],
					description: "Video shape under the 832×480 cap.",
				},
				shape: {
					type: "string",
					enum: ["portrait", "square", "landscape"],
					description:
						"Image shape. portrait 768×1344, square 1024, landscape 1344×768.",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				status: { type: "string" },
				jobId: { type: "string" },
				segmentId: { type: "string" },
				replayOf: { type: "string" },
				tool: { type: "string" },
				seed: { type: "number" },
				width: { type: "number" },
				height: { type: "number" },
				clamped: { type: "boolean" },
				note: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["status", "seed", "width", "height"],
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const { replayComfyGeneration } = await import("@/lib/ai-content/comfy-replay");
			const num = (value: unknown) => {
				const n = Number(value);
				return Number.isFinite(n) ? n : undefined;
			};
			const text = (value: unknown) =>
				typeof value === "string" && value.trim() ? value.trim() : null;
			return replayComfyGeneration({
				supabase: ctx.supabase,
				userId: ctx.userId,
				jobId: text(args.jobId),
				segmentId: text(args.segmentId),
				mediaId: text(args.mediaId),
				width: num(args.width),
				height: num(args.height),
				ratio: text(args.ratio) ?? undefined,
				shape: text(args.shape) ?? undefined,
			});
		},
	},
	{
		name: "editor_interview",
		description:
			"Street Interview: two people drawn from a description or a photo each, placed on a described or photographed place, speaking lines in turn with a reporter's microphone between them. Each line is its own Wan clip (a long answer is split on its own); the camera alternates between the two-shot and a single on the speaker, lines are upscaled 2x, one ambient bed goes under the join. Options: openingSec (establishing shot of the empty place with a slow drift), jcut (the answer is heard a few frames before the cut to the speaker, default on), plateCandidates (composes of the two-shot scored by the face layout check, default 3), parallel (lines and plate candidates rendered across every live interview box, default on), stillCache (a still drawn before for the same words comes back from storage, default on). A single whose face turns past 45 degrees from the camera is drawn once more at a new seed; a long answer cuts away to the listener or to a drift on the empty place; a portrait frame draws the place with its own wrapper. Runs on an interview 3090; poll with mcp_job_status (a 3-line piece is about an hour on one box). Returns { ok, url, width, height, durationSec, captionsUrl (SRT, one cue per spoken chunk, timed from the synthesis — editor_captions_io op:import takes its text), stills { left, right, background, plate }, lines (each line's clips by url), cuts (where each clip starts, for editor_add_marker) }. The video is copied into this MCP account's My Files. To render some lines again: fromJobId (a finished interview) + lines (1-based), with beats only when the words change; the plate, stills and the other lines are kept, so one line is about ten minutes. To add, insert, remove or rewrite lines: fromJobId + the new beats + keep ({newIndex: priorIndex} for the lines kept); only the rest render.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				leftPrompt: { type: "string", description: "Who stands on the left. A photo URL (leftImageUrl) can stand in for this." },
				rightPrompt: { type: "string", description: "Who stands on the right. A photo URL (rightImageUrl) can stand in for this." },
				leftImageUrl: { type: "string", description: "https URL of a photo of the left person." },
				rightImageUrl: { type: "string", description: "https URL of a photo of the right person." },
				leftVoice: { type: "string", description: "Kokoro voice id for the left person, such as af_heart. Ignored for a voice clone." },
				rightVoice: { type: "string", description: "Kokoro voice id for the right person, such as am_adam." },
				leftEngine: { type: "string", enum: ["kokoro", "chatterbox"], description: "chatterbox clones the voice in leftRefAudioUrl." },
				rightEngine: { type: "string", enum: ["kokoro", "chatterbox"], description: "chatterbox clones the voice in rightRefAudioUrl." },
				leftRefAudioUrl: { type: "string", description: "https URL of a short recording of the left person's voice." },
				rightRefAudioUrl: { type: "string", description: "https URL of a short recording of the right person's voice." },
				backgroundPrompt: { type: "string", description: "The place. A background photo URL (backgroundUrl) can stand in for this." },
				backgroundUrl: { type: "string", description: "https URL of a photo of the place." },
				beats: {
					type: "array",
					description:
						"The lines in order, up to 12. The first starts on the opening place. A later line starts fresh from the plate (default, sharpest), continues from the previous two-shot, or starts on a new background (backgroundPrompt or backgroundUrl on that line). shot overrides the alternating camera for one line.",
					items: {
						type: "object",
						properties: {
							who: { type: "string", enum: ["left", "right"] },
							text: { type: "string" },
							translation: { type: "string", description: "The words that person speaks, when the line is written in another language." },
							motion: { type: "string", description: "Optional: what else happens in the shot." },
							start: { type: "string", enum: ["plate", "previous", "background"] },
							shot: { type: "string", enum: ["two", "close"] },
							backgroundPrompt: { type: "string" },
							backgroundUrl: { type: "string" },
						},
						required: ["who", "text"],
					},
				},
				openingSec: { type: "number", description: "Establishing shot of the empty place before the first two-shot, 0–3 seconds (1.5 is the usual opener). Omit or 0 for none." },
				jcut: { type: "boolean", description: "The answer's sound leads the cut to the speaker's single by a few frames. Default true." },
				plateCandidates: { type: "number", description: "Composes of the two-shot plate to draw, 1–3; the face layout check keeps the best. Default 3." },
				parallel: { type: "boolean", description: "Lines and plate candidates across every live interview box. Default true; needs more than one box to matter." },
				stillCache: { type: "boolean", description: "Reuse a person or place still drawn before for the same words and size (skips about three minutes of txt2img per still). Default true; false draws every still again." },
				aspectRatio: { type: "string", description: "16:9 (default, 832x480), 9:16, 1:1, 4:5, 4:3, 3:4, 3:2, 2:3, 1.91:1 or 21:9." },
				width: { type: "number" },
				height: { type: "number" },
				seed: { type: "number", description: "The person's Hugging Face only: 1 to 4294967295. Omit for a new random one." },
				fromJobId: { type: "string", description: "A finished interview to render some lines of again; its people, place, plate and the other lines are kept." },
				lines: { type: "array", items: { type: "number" }, description: "With fromJobId: the lines to render again, counted from 1." },
				keep: {
					type: "object",
					additionalProperties: { type: "number" },
					description:
						"With fromJobId and a new beats list: {newIndex: priorIndex} (from 0) for the lines kept from the earlier result; every other line renders. Adds, inserts, removes or rewrites lines without redrawing the rest.",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				status: { type: "string" },
				jobId: { type: "string" },
				url: { type: "string" },
				captionsUrl: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				durationSec: { type: "number" },
				stills: { type: "object", additionalProperties: true },
				lines: { type: "array", items: { type: "object", additionalProperties: true } },
				cuts: { type: "array", items: { type: "object", additionalProperties: true } },
				nextStep: NEXT_STEP_SCHEMA,
			},
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const { interviewJobArgs, interviewRedoArgs } = await import("@/lib/interview/job");
			const { dispatchBrowserJob } = await import("../relay");
			let jobArgs: Record<string, unknown>;
			try {
				const raw = args as Record<string, unknown>;
				jobArgs = raw.fromJobId
					? await interviewRedoArgs(raw, async (jobId) => {
							const { data } = await ctx.supabase
								.from("mcp_jobs")
								.select("id, tool, status, args, result")
								.eq("id", jobId)
								.eq("user_id", ctx.userId)
								.maybeSingle();
							return (data as import("@/lib/interview/job").InterviewJobRow | null) ?? null;
						})
					: interviewJobArgs(raw);
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : "Check the interview.", 400);
			}
			return dispatchBrowserJob({
				userId: ctx.userId,
				tool: "editor_interview",
				args: jobArgs,
				handoff: true,
			});
		},
	},
	{
		name: "editor_animate_scene",
		description:
			"Turn a still into a short 2D scene video on the cloud worker: Wan 2.2 I2V 14B walks the character, or T2V 14B invents the clip (backend t2v). Talking: pass `script` + voiceId (Kokoro or a Chatterbox clone) or a `cast`, and Wan 2.2 S2V moves the still and lip-syncs it in one pass (every speaking scene; it needs the start still and takes no endImage). One call is ~5 s of motion (Wan 81 frames) at up to 832×480; chain a longer scene with continueFrom = the previous result.url. A talking hop is 16–21 min GPU plus queue. The clip lands in this MCP account's My Files; poll mcp_job_status. Returns { ok, url, mediaId?, storage, durationSec, width, height, mode: i2v|talking_scene|still_hold, voiceId }. Read action-editor://skills/ai-content",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				videoModel: {
					type: "string",
					enum: ["wan-14b", "wan-5b"],
					default: "wan-14b",
					description: "wan-14b: Wan 2.2 A14B. wan-5b: Wan 2.2 TI2V 5B, faster and lighter, 24 fps, 5 s at most, no endImage. Speech always uses S2V 14B.",
				},
				image: {
					type: "string",
					description:
						"The still: a mediaId in this project, or an http(s) URL. Required for I2V. Omit with backend=t2v (prompt invents the clip). When continueFrom is set, the worker uses that clip's last frame instead.",
				},
				continueFrom: {
					type: "string",
					description:
						"Previous result.url (http): starts this clip from that video's last frame, to chain a longer scene. One call is ~5 s of new motion.",
				},
				endImage: {
					type: "string",
					description:
						"Optional last-frame still (http URL) for Wan 2.2 I2V 14B interior regen. Motion interpolates start_image → end_image.",
				},
				videoUrl: {
					type: "string",
					description:
						"Existing silent clip (http), used as is. With a script the worker draws again from the still with Wan S2V; a clip with a script and no still is refused (a voice cannot be put on an existing clip).",
				},
				wanPlateUrl: {
					type: "string",
					description:
						"Stored Wan I2V plate (http) from a previous silent hop. Ignored with a script: S2V draws a speaking hop again from its still.",
				},
				talkingStyle: {
					type: "string",
					enum: ["auto", "photo", "stylized"],
					description:
						"What the start still is. auto classifies it; photo closes an open mouth with an image edit before S2V; stylized leaves a drawn still as it is.",
					default: "auto",
				},
				motionPrompt: {
					type: "string",
					description:
						"What should move. Default: the character walks left-to-right, same clothes and face. Empty with closeUp:true and a script draws an idle head-and-shoulders take with S2V.",
				},
				script: {
					type: "string",
					description:
						"What the character says. Builds a one-person cast when `cast` is omitted. Empty = motion only.",
				},
				voiceId: {
					type: "string",
					description:
						"Kokoro id or clone:{uuid} from ai_list_voices. Used with `script`.",
				},
				speakerName: {
					type: "string",
					description: "Label for the `script` speaker.",
					default: "character",
				},
				durationSec: {
					type: "number",
					description:
						"Clip length 1–5s (finished file 1–12). This is how much new motion you get. A 1-word line does not fill it — use speechStartSec to place the line inside the clip.",
				},
				speechStartSec: {
					type: "number",
					description:
						"Seconds of quiet before the line. Example: durationSec 5 + speechStartSec 2 + a ~1s word → 2s motion, 1s lip-sync, 2s quiet. Alias: padBeforeSec.",
					default: 0,
				},
				fps: { type: "number", description: "8..30.", default: 16 },
				ratio: {
					type: "string",
					enum: ["16:9", "9:16", "1:1"],
					description:
						"Scene shape under the 832×480 cap: 16:9 → 832×480, 9:16 → 480×832, 1:1 → 480×480. Wins over orientation. I2V center-crops the still to this ratio.",
				},
				orientation: {
					type: "string",
					enum: ["portrait", "landscape", "square"],
					description:
						"portrait (9:16 / 480×832), landscape (16:9 / 832×480), square (1:1 / 480×480). vertical/horizontal aliases are accepted on the worker. Ignored when ratio or width+height is set.",
				},
				width: {
					type: "number",
					description:
						"Exact width px, only with height. Snapped to a multiple of 16 and clamped so the long side is ≤832 and the short side is ≤480.",
				},
				height: {
					type: "number",
					description: "Exact height px, only with width.",
				},
				provider: {
					type: "string",
					enum: [...ACCOUNT_PROVIDER_IDS],
					description:
						"Leave this out for our engine. heygen or higgsfield: the person's own AI account, as on editor_generate_image (image must be an https URL).",
				},
				model: ACCOUNT_MODEL_ARG,
				input: ACCOUNT_INPUT_ARG,
				backend: {
					type: "string",
					description:
						"Silent scenes only: auto and wan = Wan 2.2 I2V 14B (needs a still); t2v = T2V 14B (prompt only). Any scene with a script or cast is Wan 2.2 S2V whatever is set here.",
					default: "auto",
					enum: ["auto", "wan", "t2v", "s2v"],
				},
				framing: {
					type: "string",
					description:
						"auto keeps the still (a walk + script crops only to find the mouth); bust/close crop to the upper body; full lip-syncs the whole frame (may pick the wrong face).",
					default: "auto",
					enum: ["auto", "bust", "close", "full"],
				},
				closeUp: {
					type: "boolean",
					description:
						"If true and motionPrompt is empty, a speaking scene is an idle head-and-shoulders take (S2V); a silent one holds the still.",
				},
				bed: {
					type: "string",
					description:
						"Ambient CC loop at about -18 dB under speech. auto picks from the motion prompt, else a frame, else room on a close-up. water = stream/pour; waves = surf.",
					default: "auto",
					enum: [
						"auto",
						"birds",
						"water",
						"waves",
						"rain",
						"street",
						"room",
						"none",
					],
				},
				generateDialogue: {
					type: "boolean",
					description:
						"If true and a cast member has no lines, invent a one-liner. Prefer passing lines yourself.",
				},
				cast: {
					type: "array",
					description:
						"0–1 speaker per AI content hop (another turn is another scene; this tool still takes two sequential turns). Empty = I2V only. hint + referenceImage pick the face.",
					items: {
						type: "object",
						properties: {
							name: { type: "string", description: "Label for this speaker." },
							voiceId: {
								type: "string",
								description: "Kokoro id or clone:{uuid} from ai_list_voices.",
							},
							lines: {
								type: "array",
								items: { type: "string" },
								description: "What they say, in order.",
							},
							startSec: {
								type: "number",
								description:
									"When this speaker’s line starts inside the clip (default 0, or after the previous speaker).",
							},
							hint: {
								type: "string",
								enum: ["left", "right"],
								description:
									"Which person in a two-shot to lip-sync. The other stays in frame, mouth closed.",
							},
							referenceImage: {
								type: "string",
								description:
									"Still of the speaking avatar, to tell the speaker apart in a two-shot.",
							},
						},
						required: ["name"],
					},
				},
				quality: {
					type: "string",
					enum: ["draft", "standard", "final"],
					description:
						"Sampler tier, not resolution (832x480 cap): draft 12 steps, standard 20, final 30 + guidance + 2x upscale. Default standard with speech, else draft. fast|full = old names.",
				},
				seed: {
					type: "number",
					description:
						"Wan sampler seed. Omit for a fresh take; pass a previous result's seed to reproduce it (same prompt, size, steps and tier).",
				},
				add: {
					type: "boolean",
					description:
						"Unused on the local tab; the worker returns the video URL.",
				},
				start: {
					type: "number",
					description: "Seconds, if a tab places the clip.",
					default: 0,
				},
				trackId: { type: "string" },
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				url: { type: "string" },
				mediaId: { type: "string" },
				durationSec: { type: "number" },
				width: { type: "number" },
				height: { type: "number" },
				seed: {
					type: "number",
					description:
						"Seed this take rendered with. Pass it back as `seed` to reproduce the take.",
				},
				generationParams: {
					type: "object",
					additionalProperties: true,
					description:
						"What the worker rendered with: quality tier, fps, durationSec, attention backend.",
				},
				mode: {
					type: "string",
					description: "i2v | talking_scene | still_hold",
				},
				talkingStyle: {
					type: "string",
					description: "photo | stylized — what the start still was read as.",
				},
				wanPlateUrl: {
					type: "string",
					description:
						"Wan I2V take of a silent hop, before the trim.",
				},
				mouthClosed: {
					type: "boolean",
					description:
						"Start still had an open mouth and was closed with a klein edit before Wan.",
				},
				mouthEdits: {
					type: "number",
					description: "Close-mouth edits run: 1 = the first worked, 2 = the retry ran.",
				},
				closedStillUrl: {
					type: "string",
					description: "Closed-mouth start still used for Wan I2V.",
				},
				voiceId: { type: "string" },
				cast: {
					type: "array",
					items: {
						type: "object",
						properties: {
							name: { type: "string" },
							voiceId: { type: "string" },
						},
					},
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_open_saved_job",
		description:
			"The jobs the person's Hugging Face saved to their own bucket (every Hugging Face job is saved there before it starts; Settings → My GPU → Connections), guests included. op list: newest first, or only `id`. op open (folder or id): its finished pictures and clips into the media library (all: true brings the pieces made along the way too; add: true puts a clip on the timeline), with the title and settings it was made with. Returns { ok, bucket, jobs } or { ok, folder, id, kind, title, settings, media }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["list", "open"], default: "list" },
				id: { type: "string", description: "A job id (the end of its folder name), a folder or a link to it." },
				folder: { type: "string", description: "op open: a folder from op list, such as 2026-12-10/110129-edit-72398b14e7." },
				limit: { type: "number", description: "op list: how many, newest first (1..200).", default: 20 },
				add: { type: "boolean", description: "op open: put a clip on the timeline too.", default: false },
				all: { type: "boolean", description: "op open: every file the job kept, not only its finished results.", default: false },
			},
		},
	},
	{
		name: "editor_upscale_video",
		description:
			"2× (default) or 4× a finished clip on the cloud worker with Real-ESRGAN ncnn (Video2X-style: extract frames → upscale → remux audio). Call this AFTER editor_animate_scene — not inside the Wan graph, and not by raising generate size. Wan stays capped at 832×480 / 480×832 / 480×480; this pass turns 832×480 into ~1664×960. Unloads Comfy first so 14B is off the card. Needs comfy_upscale (baked on Clore INCLUDE_COMFY images). scale 4 is allowed when the long side would stay ≤3840. Source cap 45s / 720 frames. Typical 5s 480p clip: ~1–2 min. Worker-only; poll with mcp_job_status. The upscaled clip is copied into this MCP account's My Files (HighLevel). Returns { ok, url, storage, width, height, scale, model, durationSec }.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				video: {
					type: "string",
					description:
						"http(s) URL of the clip to upscale — usually editor_animate_scene result.url. A still image URL also works.",
				},
				scale: {
					type: "number",
					enum: [2, 4],
					description: "4 is refused when the long side would exceed 3840.",
					default: 2,
				},
				model: {
					type: "string",
					enum: ["animevideov3", "x4plus", "x4plus-anime"],
					description:
						"animevideov3 for video; x4plus / x4plus-anime for stills, scale 4 only.",
					default: "animevideov3",
				},
			},
			required: ["video"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				url: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				scale: { type: "number" },
				model: { type: "string" },
				durationSec: { type: "number" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_photo",
		description:
			"Layered photo editing on an image: layers with blend modes and opacity, the three retouch tools, and the eight adjustments — then `export`, which renders the composite into the media library as an ordinary image. NOTHING BEFORE `export` CHANGES A RENDERED FRAME: layers and adjustments live in the photo project until the composite is exported, so an edit you don't export is an edit the timeline never sees. Usual run: `open` on a mediaId (from editor_set_project op:'listMedia') → `retouch` / `addAdjustment` / `addLayer` → `export` with replaceMediaId set to the image you opened, which swaps the new pixels under the clips already on the timeline and keeps their position and timing. Retouch coordinates are PIXELS from the image's top-left, not normalized. Adjustment `value` ranges differ per type: brightness/temperature/highlights/shadows/vibrance -1..1, contrast/saturation 0..2, exposure -2..2. Layer indices run bottom-first, matching the draw order. Returns { ok, op, photoProjectId, layers[], mediaId?, url?, clipId? }.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				op: {
					type: "string",
					enum: [
						"list",
						"open",
						"create",
						"addLayer",
						"removeLayer",
						"reorderLayers",
						"setLayer",
						"duplicateLayer",
						"retouch",
						"addAdjustment",
						"updateAdjustment",
						"removeAdjustment",
						"flatten",
						"export",
					],
				},
				photoProjectId: {
					type: "string",
					description: "Every op except open, create, and list.",
				},
				image: {
					type: "string",
					description:
						"open: the image to edit — a mediaId in this project, or a URL (which is imported first). addLayer: the image the new layer holds.",
				},
				name: {
					type: "string",
					description: "create/addLayer: a name. setLayer: renames the layer.",
				},
				width: { type: "number", description: "create: canvas px." },
				height: { type: "number", description: "create: canvas px." },
				layerId: {
					type: "string",
					description:
						"removeLayer/setLayer/duplicateLayer/retouch and the adjustment ops.",
				},
				fromIndex: {
					type: "number",
					description: "reorderLayers: 0-based from the bottom of the stack.",
				},
				toIndex: { type: "number", description: "reorderLayers." },
				visible: { type: "boolean", description: "setLayer." },
				opacity: {
					type: "number",
					description: "setLayer/addLayer: 0..1.",
				},
				blendMode: {
					type: "string",
					enum: [
						"normal",
						"multiply",
						"screen",
						"overlay",
						"softLight",
						"hardLight",
						"colorDodge",
						"colorBurn",
						"difference",
						"exclusion",
						"hue",
						"saturation",
						"color",
						"luminosity",
					],
					description: "setLayer/addLayer.",
				},
				locked: {
					type: "boolean",
					description:
						"setLayer: a locked layer refuses retouch strokes rather than failing the call.",
				},
				active: {
					type: "boolean",
					description: "setLayer: make this the selected layer.",
				},
				tool: {
					type: "string",
					enum: ["spotHeal", "cloneStamp", "redEyeRemoval"],
					description:
						"retouch. These three are the whole toolset — there is no dodge, burn, or skin smoothing.",
				},
				x: {
					type: "number",
					description: "retouch: pixels from the image's left edge.",
				},
				y: {
					type: "number",
					description: "retouch: pixels from the image's top edge.",
				},
				radius: {
					type: "number",
					description:
						"retouch: brush radius in pixels (default from the brush).",
				},
				sourceX: {
					type: "number",
					description:
						"retouch cloneStamp: the point to copy pixels FROM. Required the first time.",
				},
				sourceY: { type: "number", description: "retouch cloneStamp." },
				type: {
					type: "string",
					enum: [
						"brightness",
						"contrast",
						"saturation",
						"temperature",
						"exposure",
						"highlights",
						"shadows",
						"vibrance",
					],
					description: "addAdjustment. These eight are the ones that render.",
				},
				value: {
					type: "number",
					description:
						"addAdjustment/updateAdjustment: strength, clamped to the type's range (see the description).",
				},
				adjustmentId: {
					type: "string",
					description: "updateAdjustment/removeAdjustment, from op:'list'.",
				},
				replaceMediaId: {
					type: "string",
					description:
						"export: swap the composite under every clip using this media item, keeping their timing and transforms. Usually the mediaId you opened.",
				},
				add: {
					type: "boolean",
					description:
						"export: also place the composite as a new image clip; replaceMediaId is usually what you want.",
					default: false,
				},
				start: { type: "number", description: "export add: seconds.", default: 0 },
				duration: {
					type: "number",
					description: "export add: seconds on screen.",
					default: 5,
				},
				trackId: {
					type: "string",
					description: "export add: defaults to a new image track.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				photoProjectId: { type: "string" },
				name: { type: "string" },
				width: { type: "number" },
				height: { type: "number" },
				sourceMediaId: { type: "string" },
				selectedLayerId: { type: "string" },
				layers: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				photoProjects: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				layerId: { type: "string" },
				adjustmentId: { type: "string" },
				value: { type: "number" },
				tool: { type: "string" },
				applied: { type: "boolean" },
				changed: { type: "array", items: { type: "string" } },
				mediaId: { type: "string" },
				url: { type: "string" },
				added: { type: "boolean" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				replacedClips: { type: "array", items: { type: "string" } },
				warning: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "op"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_ai_scene",
		description:
			"Author an AI Scene on the timeline: a run of AI-generated video clips (hops) that play end to end and move as one block, plus the recipe behind them (cast, stills, prompts, narration, voice). Every AI video is a scene, even a single take, so it can be extended or regenerated. set edits the recipe only; nothing renders until generate / regenerate. Cloud modes are slow and return jobs[] to poll with mcp_job_status; a local scene returns once the WebM is on the clip. Each segment is capped by its renderer (~5 s Wan, 4 s local at 12 fps), so a longer scene is more segments. Returns { ok, op, sceneId, clipIds, segments, jobs?, url? }. Read action-editor://skills/ai-content",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: [...AI_SCENE_OP_NAMES] },
				sceneId: {
					type: "string",
					description: "The scene to act on. Any clipId in it works too.",
				},
				clipId: {
					type: "string",
					description:
						"A timeline clip. Identifies the scene, and for set/generate/remove_hop/composeStill also picks WHICH segment.",
				},
				hopIndex: {
					type: "number",
					description:
						"Alternative to clipId for picking a segment: 0-based position in the run.",
				},
				trackId: {
					type: "string",
					description:
						"create/import: target video track (auto-chosen or created otherwise).",
				},
				start: {
					type: "number",
					description: "create/import: timeline seconds.",
					default: 0,
				},
				mode: {
					type: "string",
					enum: ["t2v", "i2v", "local"],
					description:
						"t2v = from the prompt; i2v = from each segment's startFrameUrl; local = a parallax move over that still in the user's WebGPU tab (seconds, no worker, no lip-sync).",
				},
				localMotion: {
					type: "object",
					description:
						"mode:local only. { strengthX?, strengthY?, fps? }: drift in px (0–40, default 12/8) and playback rate (6/8/12/15/24, default 12); faster caps the segment shorter.",
					additionalProperties: true,
				},
				motionPrompt: {
					type: "string",
					description: "What happens in the shot.",
				},
				script: {
					type: "string",
					description:
						"Narration lip-synced onto this segment. Duration is independent — the script does not auto-resize the clip. Keep a line under ~12 words / 5s or add another hop.",
				},
				voiceId: {
					type: "string",
					description:
						"Scene default voice (set), or the new segment's (add_hop).",
				},
				exaggeration: {
					type: "number",
					description:
						"Clone expressiveness 0–1.5 for Chatterbox voices on this scene.",
				},
				hopVoiceId: {
					type: "string",
					description: "set: override the voice on the named segment only.",
				},
				generationId: {
					type: "string",
					description:
						"generate/regenerate: existing avatar_generations id — hop runs on the server (no editor tab). import: stamp the source generation for later regeneration.",
				},
				storylineId: {
					type: "string",
					description:
						"generate/regenerate: existing storyline. Used to find or start the generation without a tab.",
				},
				videoUrl: {
					type: "string",
					description:
						"generate/regenerate: existing clip to lip-sync (skips Wan).",
				},
				reuseMotion: {
					type: "boolean",
					description:
						"generate/regenerate: lip-sync the previous hop's stored Wan plate (not the already-overlaid talking MP4).",
				},
				talkingStyle: {
					type: "string",
					enum: ["auto", "photo", "stylized"],
					description:
						"generate/regenerate: overlay style. auto classifies from the start still.",
				},
				quality: {
					type: "string",
					enum: ["draft", "standard", "final"],
					description:
						"Sampler tier, not resolution (832x480 cap). draft 12 steps, standard 20, final 30 + guidance + 2x upscale. Default standard when the hop speaks, draft for motion only. fast|full are the old names.",
				},
				speakerAvatarId: {
					type: "string",
					description: "Which avatar speaks this segment.",
				},
				avatarId: {
					type: "string",
					description: "set: the scene's lead avatar.",
				},
				startFrameUrl: {
					type: "string",
					description: "First frame of the segment (i2v).",
				},
				endFrameUrl: {
					type: "string",
					description:
						"Frame to land on. An end still with no start still is rejected — there is nothing to animate from.",
				},
				durationSec: {
					type: "number",
					description:
						"Seconds for the named segment. Resizes the clip immediately and ripples the segments after it. Clamped to the backend cap.",
				},
				sortOrder: {
					type: "number",
					description: "add_hop: insert at this position instead of appending.",
				},
				clipIds: {
					type: "array",
					items: { type: "string" },
					description: "reorder_hops: the new play order.",
				},
				selectedAvatars: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "set/create: avatarId → chosen still URL.",
				},
				selectedObjects: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "set/create: objectId → chosen still URL.",
				},
				layout: {
					type: "string",
					enum: ["shared_scene", "alternate"],
					description:
						"Required once two or more avatars are in the scene: one shot together, or alternating shots.",
				},
				hops: {
					type: "array",
					description:
						"import: already-rendered segments, in play order. Each { url, durationSec?, motionPrompt?, script?, startFrameUrl?, endFrameUrl?, lastFrameUrl? }.",
					items: { type: "object", additionalProperties: true },
				},
				outputId: {
					type: "string",
					description: "import: stamp the source joined output.",
				},
				prompt: {
					type: "string",
					description: "composeStill: how the reference images fit together.",
				},
				images: {
					type: "array",
					items: { type: "string" },
					description:
						"composeStill: reference image URLs. Defaults to the scene's chosen avatar + object stills.",
				},
				slot: {
					type: "string",
					enum: ["start", "end"],
					description: "composeStill: which frame to write.",
					default: "start",
				},
				width: { type: "number", description: "composeStill: pixels." },
				height: { type: "number", description: "composeStill: pixels." },
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				sceneId: { type: "string" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				mode: { type: "string" },
				clipIds: { type: "array", items: { type: "string" } },
				segments: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				jobs: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				url: { type: "string" },
				deleted: { type: "boolean" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_ai_image",
		description:
			'Author an AI Image on the timeline: a generated still that keeps the recipe that made it, so it can be regenerated after a prompt or reference change instead of rebuilt. Modes: "t2i" text to image (Qwen-Image); "i2i" start from one picture and describe the change; "compose" combine an avatar still, one or more object stills, and extra references (backgrounds, props) into one picture tied together by the prompt (FLUX.2 klein) — reference order is what "Picture 1", "Picture 2" mean in the prompt. Ops: `get`, `create` (places a pending image clip plus its recipe), `set` (patch prompt / mode / avatarId / avatarImageUrl / objectIds / objectImageUrls / extraImageUrls / initImageUrl / width / height / durationSec), `generate` (render it; SLOW, may return a jobId to poll with mcp_job_status), `delete`. durationSec is how long the still is held on the timeline and is the same number as the clip\'s duration. Avatars and objects are created with avatar_create / object_create; this tool only references them.',
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: [...AI_IMAGE_OP_NAMES] },
				clipId: {
					type: "string",
					description: "The image clip. Required for everything except create.",
				},
				trackId: {
					type: "string",
					description: "create: target image track (auto-created otherwise).",
				},
				start: { type: "number", description: "create: timeline seconds." },
				durationSec: {
					type: "number",
					description:
						"How long the still is held. Resizes the clip immediately.",
				},
				mode: { type: "string", enum: ["t2i", "i2i", "compose"] },
				prompt: {
					type: "string",
					description: "What the picture should show.",
				},
				avatarId: { type: "string", description: "compose: which avatar." },
				avatarImageUrl: {
					type: "string",
					description: "compose: which of that avatar's stills to use.",
				},
				objectIds: {
					type: "array",
					items: { type: "string" },
					description: "compose: objects in the picture.",
				},
				objectImageUrls: {
					type: "array",
					items: { type: "string" },
					description: "compose: the still chosen for each object.",
				},
				extraImageUrls: {
					type: "array",
					items: { type: "string" },
					description: "compose: backgrounds and other loose references.",
				},
				initImageUrl: {
					type: "string",
					description: "i2i: the picture to edit.",
				},
				width: { type: "number" },
				height: { type: "number" },
				strength: {
					type: "number",
					description: "i2i: how far from the source to go, 0..1.",
				},
			},
			required: ["op"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				op: { type: "string" },
				clipId: { type: "string" },
				trackId: { type: "string" },
				url: { type: "string" },
				recipe: { type: "object", additionalProperties: true },
				deleted: { type: "boolean" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "editor_preview_merge_row",
		description:
			'Preview one Merge Data row on the open template, or list the rows and their values. Pass rowId or index (1-based). Omit both to list every row. Pass add:true with values ({ HOOK: "...", NAME: "..." }) to append a row on this template\'s group and preview it. Preview swaps the row into the canvas only — editor_save_template still writes the template, not this row\'s cells.',
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: {
					type: "string",
					description:
						"Pipeline that owns the group. Defaults to the pipeline selected in the editor.",
				},
				groupId: {
					type: "string",
					description:
						"Template group. Defaults to the group that contains the open template.",
				},
				rowId: { type: "string", description: "Merge row id to preview." },
				index: {
					type: "number",
					description:
						"1-based row number to preview, if you do not have rowId.",
				},
				add: {
					type: "boolean",
					description: "Append a new row from `values` and preview it.",
				},
				values: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Cell values for the new row, keyed by merge field.",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				rowId: { type: "string" },
				index: { type: "number" },
				label: { type: "string" },
				values: { type: "object", additionalProperties: { type: "string" } },
				added: { type: "boolean" },
				rows: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
];

/**
 * Optional on every editor_* call. The connection auto-binds to its own session
 * when this is omitted; pass it when the account has more than one template open
 * so the edit cannot land on the wrong one. `editor_begin` / `editor_open`
 * return the id.
 */
const sessionIdProp = {
	type: "string",
	description:
		"Session id from editor_begin / editor_open. Pass it when more than one template is open; else omit.",
} as const;

for (const tool of editorTools) {
	const schema = tool.inputSchema;
	if (!schema || schema.type !== "object") continue;
	schema.properties = {
		...(schema.properties ?? {}),
		sessionId: sessionIdProp,
	};
}

/**
 * Every editor tool name, derived from {@link editorTools}.
 *
 * This was a hand-maintained literal array and had already drifted —
 * `editor_add_voiceover` shipped without being added to it. Deriving it means a
 * tool cannot exist in one list and not the other.
 */
export const editorToolNames: readonly string[] = editorTools.map(
	(t) => t.name,
);
