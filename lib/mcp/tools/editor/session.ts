/**
 * editor_* tools that open, read and lay out a session: begin, open, PowerPoint import, state,
 * one clip, tracks. Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import { NEXT_STEP_SCHEMA, type ToolDef } from "../../types";
import { MCP_ADDABLE_TRACK_TYPE_IDS } from "@/packages/actioneditor-core/src/types/track-types";
import { preferContainerProp } from "../prefer-container";
import {
	orientationProp,
	platformProp,
	ratioProp,
	resolutionProp,
} from "../video-format";
import { browserResult } from "./shared";

/**
 * Testing affordance, deliberately narrow, and offered on `editor_begin` only:
 * the rest of the session follows whichever device claimed the first call. Text
 * shared with the other tools that take it — see tools/prefer-container.ts.
 */
const preferContainer = preferContainerProp(
	"Later editor_* calls and exports follow whichever device claims this call.",
);

export const editorSessionTools: ToolDef[] = [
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
			"Inspect the CURRENT in-browser editor project: name, dimensions, timeline duration, and every track with its clips (id, type, start, duration, and when set mergeKey + timing policy); tracks[].index 0 is the front (top row), and a background track is drawn behind everything whatever its index. ALWAYS call this after editor_add_media and before editor_save_template / generate — confirm hasFootage:true, which means visual media is on the timeline: videoClipCount>=1 for a video build, or imageClipCount>=1 for an image/slideshow build (both are valid finished projects). No visual clips at all, or warnings, means footage was never placed or was wiped; do NOT treat preview text-on-black as success. Returns { name, templateId?, savedVersion?, unsavedEdits, unsavedNote?, shownRow?, width, height, duration, tracks[], textClips[], subtitleCount, videoClipCount, imageClipCount, mediaItemCount, hasFootage, warnings? }.",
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
				shownRow: {
					type: "object",
					description: "The Merge Data row whose texts and files are shown in the template's place (editor_preview_merge_row).",
					additionalProperties: true,
				},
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
];
