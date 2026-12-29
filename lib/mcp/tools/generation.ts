/**
 * lib/mcp/tools/generation.ts — Definitions for BROWSER-runtime MCP tools.
 *
 * These have no server `handler`. When called, the MCP route dispatches them to
 * a connected browser session via the relay bus (lib/mcp/relay.ts). The browser
 * runs them (packages/actioneditor-editor/services/mcp-relay-client.ts) using the
 * existing in-browser pipelines (local LLM clip detection, social-meta
 * generation, WebCodecs/ShotStack rendering) and posts the result back.
 *
 * The tool NAMES here MUST match the handler keys in the browser relay client.
 */

import {
	type JsonSchemaNode,
	NEXT_STEP_SCHEMA,
	RUNNING_JOB_SCHEMA,
	type ToolDef,
} from "../types";
import {
	exportQualityProps,
	orientationProp,
	platformProp,
	ratioProp,
	resolutionProp,
} from "./video-format";
import { preferContainerProp } from "./prefer-container";

/**
 * Wrap a browser tool's final-result schema so it also accepts the relay's
 * running-job handle (any browser tool may hand off to polling before it
 * finishes). Poll mcp_job_status with the returned jobId for the final result.
 */
function browserResult(resultSchema: JsonSchemaNode): JsonSchemaNode {
	// Strict MCP clients (e.g. Cursor) reject a tools/list entry whose
	// outputSchema has no object root, so keep an explicit `type: "object"`
	// alongside the anyOf. Both branches are objects, so this doesn't change
	// server-side ajv validation semantics.
	return { type: "object", anyOf: [resultSchema, RUNNING_JOB_SCHEMA] };
}

/** A generated-video entry shared by the generate_* batch tools. */
const GENERATED_VIDEO: JsonSchemaNode = {
	type: "object",
	properties: {
		title: { type: "string" },
		videoUrl: { type: "string" },
		queueItemId: { type: ["string", "null"] },
		templateId: { type: ["string", "null"] },
		ratioId: { type: ["string", "null"] },
		durationSec: { type: "number" },
		width: { type: "number" },
		height: { type: "number" },
		quality: { type: "string" },
	},
	additionalProperties: true,
};

export const browserToolNames = [
	"ai_load_model",
	"ai_preview_voice",
	"ai_create_cloned_voice",
	"provider_browse",
	"source_transcribe",
	"source_rechunk",
	"clip_generate_ideas",
	"template_author",
	"template_render_image",
	"template_render_video",
	"template_render_gif",
	"template_render_audio",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"generate_run",
	"generate_social_meta",
] as const;

export const generationTools: ToolDef[] = [
	{
		name: "ai_load_model",
		description:
			"Warm a model and report where work can run. Looks at the user's desktop browser first, then our machines: full Chrome editor, light Chrome editor, and Clore Comfy. The warm goes to the first Chrome that already has that model (their tab, then the full editor, then the light editor). Text warms on any of those. The talking portrait warms on a WebGPU tab or the full editor — not the light image. svgGraphics is not warmed. Pictures (Qwen-Image) and generated motion (Wan) run on Clore Comfy and are not warmed here. Returns yours, ours, warm, and note, plus the warm result when a Chrome loaded the model. Only one generative model owns a GPU at a time, so warming one evicts another.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				category: {
					type: "string",
					enum: [
						"clipping",
						"contentWriting",
						"svgGraphics",
						"talkingPortrait",
					],
					default: "clipping",
					description:
						"What to warm. Text categories load an LLM; talkingPortrait loads the WebGPU portrait models.",
				},
				modelId: {
					type: "string",
					description:
						"Optional explicit model id from ai_list_models. LLM categories only — overrides category.",
				},
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				modelId: { type: "string" },
				category: { type: "string" },
				ready: {
					description:
						"Generative categories: whether the model is now loaded and usable.",
					type: "boolean",
				},
				missing: {
					description:
						"Generative categories: model files the deployment has not published, which is why a call would fall back.",
					type: "array",
					items: { type: "string" },
				},
				notice: { type: ["string", "null"] },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "ai_preview_voice",
		description:
			"AUDITION TTS voices (Kokoro or Chatterbox clone: ids): synthesize a short spoken sample in the connected browser, upload each, and return a public audio URL. Prefer ai_list_voices previewUrl when present. Clone voices may download ~1.5GB Chatterbox on first use. Pass voiceIds (array) or voiceId, optional text/speed. Returns { ok, text, samples:[{ voiceId, name, text, previewUrl, durationSec }], errors }. The first call may be slow while the ~50MB Kokoro model downloads (progress is streamed, heartbeats keep the job alive; may return a RunningJobHandle to poll with mcp_job_status). Requires an open browser tab signed in to your account.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				voiceIds: {
					type: "array",
					items: { type: "string" },
					description:
						"Kokoro voice ids to preview (from ai_list_voices), e.g. ['am_adam','af_heart'].",
				},
				voiceId: {
					type: "string",
					description: "A single Kokoro voice id (alternative to voiceIds).",
				},
				text: {
					type: "string",
					description:
						"Optional custom sample sentence to speak (keep short). Defaults to a neutral demo line.",
				},
				speed: {
					type: "number",
					default: 1,
					description: "Speech rate 0.5–2.",
				},
				preferContainer: preferContainerProp(
					"Use for a standalone call; auditions in a worker editor session already run there.",
				),
			},
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				text: { type: ["string", "null"] },
				samples: {
					type: "array",
					items: {
						type: "object",
						properties: {
							voiceId: { type: "string" },
							name: { type: "string" },
							text: { type: "string" },
							previewUrl: { type: "string" },
							durationSec: { type: "number" },
						},
						required: ["voiceId", "previewUrl"],
					},
				},
				errors: { type: "array", items: { type: "string" } },
			},
			required: ["ok", "samples"],
			additionalProperties: true,
		}),
	},
	{
		name: "ai_create_cloned_voice",
		description:
			"Create an account-level Chatterbox voice clone from one or more reference audio URLs. About 10 seconds of clean, continuous speech is what the clone is built from — a longer recording is fine and is not a problem to pass, since only the window that gets used is read. Use startSec/durationSec to point at a clean passage inside a long take rather than accepting its opening seconds, and provider+sourceFileId when the recording was uploaded in parts. Runs in the connected browser: may download ~1.5GB on first use, encodes the speaker, generates a preview, and saves the voice. Returns { ok, voiceId, name, previewUrl } where voiceId is 'clone:{uuid}' for use with editor_add_voiceover / editor_add_presenter. Emotion tags are not supported. Requires an open browser tab.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Display name for the cloned voice.",
				},
				sampleUrls: {
					type: "array",
					items: { type: "string" },
					description:
						"One or more publicly reachable audio URLs to use as reference samples.",
				},
				language: {
					type: "string",
					default: "en-US",
					description: "BCP-47 language.",
				},
				gender: { type: "string", enum: ["male", "female"] },
				exaggeration: {
					type: "number",
					default: 0.5,
					description: "Expressiveness 0–1.5.",
				},
				startSec: {
					type: "number",
					default: 0,
					description:
						"Where the passage to clone from begins in each sample; the opening is rarely the cleanest part of a long recording.",
				},
				durationSec: {
					type: "number",
					description:
						"How much of the passage to use. Defaults to the reference cap (~15s); a longer value is trimmed to it.",
				},
				provider: {
					type: "string",
					description:
						"Provider of the samples (HighLevel | SharedStorage), for a recording uploaded in parts. With sourceFileId it finds the parts manifest so a passage past the first part can be read at all.",
				},
				sourceFileId: {
					type: "string",
					description: "Provider file id of the sample, paired with provider.",
				},
				preferContainer: preferContainerProp(
					"The worker has Chatterbox baked in; worth forcing when the tab failed the ~1.5GB download.",
				),
			},
			required: ["name", "sampleUrls"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				voiceId: { type: "string" },
				name: { type: "string" },
				previewUrl: { type: ["string", "null"] },
			},
			required: ["ok", "voiceId"],
			additionalProperties: true,
		}),
	},
	{
		name: "provider_browse",
		description:
			"DO NOT CALL unless the user already has the app open on a desktop browser. This uses that browser's HighLevel session. A phone, a headless worker, and the Salad editor images cannot run it. If no desktop tab is open, ask them to open the app on a computer and stop — do not retry on a worker. Browse one folder of a live external provider (HighLevel or SharedStorage). Returns { items } — a single list where each entry carries type: 'folder' | 'file'; open a subfolder by passing its id as folderId. Files include url and contentType. To add everything in a folder rather than inspecting it, use source_add_folder, which does not need a browser tab.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				provider: {
					type: "string",
					enum: ["HighLevel", "SharedStorage"],
				},
				sourceId: { type: "string", description: "Location/source id" },
				folderId: {
					type: "string",
					description: "Folder to open (omit for root)",
				},
			},
			required: ["provider", "sourceId"],
		},
		// The three browse routes all answer { items: [...] } with a type field per
		// entry. This used to advertise { folders, files }, which no route returns.
		outputSchema: browserResult({
			type: "object",
			properties: {
				items: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							type: { type: "string", enum: ["folder", "file"] },
							name: { type: "string" },
							size: { type: "number" },
							url: { type: "string" },
							contentType: { type: "string" },
						},
						additionalProperties: true,
					},
				},
				total: { type: "number" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "source_transcribe",
		description:
			"Transcribe a source file's audio (Whisper, word-level timestamps) and save the transcript; clip_generate_ideas and the clip_* tools need it. Pass the media url and mediaType. A logical multi-part source (source_rechunk) is transcribed part by part into one transcript. The result is { wordCount, durationSec, textPreview }, and textPreview is only the first 500 characters: read the full text or words with source_get_transcript and correct it with source_edit_transcript. Long files return { status: 'running', jobId }; poll mcp_job_status. Read action-editor://skills/clip-pipeline",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				provider: {
					type: "string",
					description: "e.g. HighLevel, SharedStorage, url",
				},
				fileId: {
					type: "string",
					description:
						"The provider file id (stable key the transcript is stored under).",
				},
				url: {
					type: "string",
					description: "Direct, fetchable URL to the video/audio media.",
				},
				mediaType: { type: "string", enum: ["video", "audio"] },
				name: {
					type: "string",
					description:
						"File name (recommended — stored alongside the transcript).",
				},
			},
			required: ["provider", "fileId", "url", "mediaType"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				provider: { type: "string" },
				fileId: { type: "string" },
				wordCount: { type: "number" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "source_rechunk",
		description:
			"DO NOT CALL unless the user already has the app open on a desktop browser. This cuts a large file on THAT browser's disk (OPFS). A phone, a headless worker, and the Salad editor images cannot run it. If no desktop tab is open, ask them to open the app on a computer and stop — do not retry on a worker. When a desktop tab is open: split an EXISTING large single-file source into overlapping stream-copy PARTS and register them as ONE logical source. Use this for multi-GB sources so deep clips decode reliably. Existing transcripts and clip ideas keyed to that fileId keep working. Long-running: returns { status:'running', jobId } — poll mcp_job_status.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				provider: {
					type: "string",
					description:
						"Provider the manifest is keyed under — the clip's own provider (e.g. HighLevel, SharedStorage).",
				},
				fileId: {
					type: "string",
					description:
						"The EXISTING file id to re-chunk; the manifest is registered under (provider, fileId) so existing clips keep working.",
				},
				url: {
					type: "string",
					description:
						"Direct, fetchable URL to the existing single-file source.",
				},
				name: { type: "string", description: "File name (recommended)." },
				uploadProvider: {
					type: "string",
					enum: ["SharedStorage", "HighLevel"],
					default: "SharedStorage",
					description: "Where to upload the parts (must be writable and return URLs).",
				},
				uploadSourceId: {
					type: "string",
					description:
						"Location/source id for the upload target (required for HighLevel; ignored for SharedStorage).",
				},
				parentFolderId: {
					type: "string",
					description:
						"Optional folder id to upload the parts into (defaults to root).",
				},
				sizeBytes: {
					type: "number",
					description:
						"Source size in bytes, if known; lets the browser check it has room first. Omitted: probed with HEAD, and the check is skipped if refused.",
				},
			},
			required: ["provider", "fileId", "url"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				provider: { type: "string" },
				fileId: { type: "string" },
				parts: {
					type: "number",
					description: "Number of parts the source was split into.",
				},
				partIds: { type: "array", items: { type: "string" } },
				totalDurationSec: { type: "number" },
			},
			additionalProperties: true,
		}),
	},
	{
		name: "clip_generate_ideas",
		description:
			"Generate clip ideas from a source file's transcript using the local AI model in the connected browser. Returns the detected clip ideas (title, score, reason, time range) and persists them. When pipelineId is set (or the relay tab has a pipeline), idea groups get CLIP_SRC plus HEADLINE from each title. Requires an open browser tab.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: {
					type: "string",
					description:
						"Optional. When set, idea_* template groups are upserted with CLIP_SRC and HEADLINE.",
				},
				provider: { type: "string" },
				fileId: { type: "string" },
				sourceVideoUrl: { type: "string" },
				sourceVideoName: { type: "string" },
				maxClips: {
					type: "number",
					description:
						"How many clip ideas to keep when maxClipsBrand is omitted. Auto uses brandIdeasPerRun.",
				},
				maxClipsBrand: {
					type: "number",
					description: "Clip ideas this run.",
				},
				minDurationSec: {
					type: "number",
					description:
						"Minimum clip length in seconds. Defaults to the pipeline Generate clip-length setting (8).",
				},
				maxDurationSec: {
					type: "number",
					description:
						"Maximum clip length in seconds. Defaults to the pipeline Generate clip-length setting (90).",
				},
			},
			required: ["provider", "fileId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				count: { type: "number" },
				ideas: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			additionalProperties: true,
		}),
	},
	{
		name: "template_author",
		description:
			"Author a NEW whole-video template for one aspect ratio from a declarative element list (background, text, image, video) and save it as a template group on a pipeline. Pass pipelineId (pipeline_list, then ask the user); without it or a pipeline selected in the open editor the call fails. Settle ratio, orientation and resolution first: video_format_resolve turns what the user said into pixels; contradictory input is rejected. Elements draw back-to-front; x/y are 0..1 canvas fractions, scale a 0..1 multiplier of the canvas-fitted size. Check frames with template_render_image; render only when asked (generate_run, not template_render_video). Returns { ok, templateId, canvas: { ratio, width, height, resolution }, nextStep }. Read action-editor://skills/publish-workflow",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: "Template name." },
				ratio: ratioProp,
				orientation: orientationProp,
				resolution: resolutionProp,
				platform: platformProp,
				width: {
					type: "number",
					description:
						"Exact canvas width in px. Only with height; overrides ratio + resolution, and errors if it contradicts either.",
				},
				height: { type: "number", description: "Exact canvas height in px." },
				background: {
					type: "string",
					description: "Optional solid background color (hex, e.g. #101010).",
				},
				pipelineId: {
					type: "string",
					description:
						"Destination pipeline. Ask the user which one (pipeline_list) if they did not name it. Save attaches a group on this pipeline even when no Generate tab is open.",
				},
				elements: {
					type: "array",
					description:
						"Drawn back-to-front, each over the previous. text uses text/font*/color; image and video use src and fit; video also trimStart.",
					items: {
						type: "object",
						properties: {
							type: { type: "string", enum: ["text", "image", "video"] },
							start: {
								type: "number",
								default: 0,
								description: "Timeline start in seconds.",
							},
							duration: {
								type: "number",
								default: 5,
								description: "On-screen duration in seconds.",
							},
							x: {
								type: "number",
								description: "Center X, 0..1 (0.5 = center).",
							},
							y: {
								type: "number",
								description: "Center Y, 0..1 (0.5 = center).",
							},
							scale: {
								type: "number",
								description: "Multiplier 0..1 of the fitted size (text: of its own size).",
							},
							opacity: { type: "number", default: 1, description: "0..1." },
							transition: {
								type: "string",
								description:
									"Entrance transition. Text: any OpenReel preset (fade, slide-up/down/left/right, scale, pop, …). Image/video: fade, slide-left, slide-right, slide-up, slide-down, zoom-in, zoom-out.",
							},
							transitionOut: {
								type: "boolean",
								description: "Also animate/fade the element out at the end.",
							},
							text: { type: "string" },
							fontFamily: { type: "string" },
							fontSize: { type: "number" },
							color: { type: "string" },
							fontWeight: { type: "number" },
							textAlign: { type: "string", enum: ["left", "center", "right"] },
							backgroundColor: { type: "string" },
							src: { type: "string", description: "Image/video URL." },
							fit: { type: "string", enum: ["cover", "contain"] },
							trimStart: {
								type: "number",
								description: "Video source in-point (seconds).",
							},
						},
						required: ["type"],
					},
				},
			},
			required: ["name", "elements"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				templateId: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "templateId"],
			additionalProperties: true,
		}),
	},
	{
		name: "template_render_image",
		description:
			"Render one frame of a saved template to a still image in the connected browser and return its public URL. Use it to verify layout, text and transitions at a few timestamps before generate_run instead of rendering a whole video blind. For 9:16 QC pass the export size (width:1080, height:1920) and sample the opening title, each segment, mid-transition and the final CTA: critical text stays in the center ~80% (~10–15% top and ~15–20% bottom clear). hideCaptions affects only the still. Returns { ok, imageUrl, templateId, time, width, height, format, captionsHidden }. Read action-editor://skills/publish-workflow",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				templateId: {
					type: "string",
					description: "The shotstack template id to render a frame of.",
				},
				time: {
					type: "number",
					default: 0,
					description: "Seconds into the template to capture.",
				},
				format: {
					type: "string",
					enum: ["jpg", "png", "webp"],
					default: "jpg",
				},
				quality: {
					type: ["string", "number"],
					pattern: "^(480p|720p|1080p|1440p|4k|project)$",
					minimum: 1,
					maximum: 100,
					default: 90,
					description:
						"Size tier 480p|720p|1080p|1440p|4k|project, or a number 1–100 = JPEG/WebP compression.",
				},
				width: {
					type: "number",
					description:
						"Output width in px; alone, the height follows the template's aspect ratio.",
				},
				height: {
					type: "number",
					description:
						"Output height in px. On its own the width follows the template's aspect ratio.",
				},
				hideCaptions: {
					type: "boolean",
					default: false,
					description: "Hide caption/subtitle tracks in the still only; the video keeps them.",
				},
			},
			required: ["templateId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				imageUrl: { type: "string" },
				templateId: { type: "string" },
				time: { type: "number" },
				width: { type: "number" },
				height: { type: "number" },
				format: { type: "string" },
				captionsHidden: { type: "boolean" },
			},
			required: ["ok", "imageUrl"],
			additionalProperties: true,
		}),
	},
	{
		name: "template_render_video",
		description:
			"ESCAPE HATCH: Render a single saved template directly to a video file in the connected browser — bypasses the pipeline's Merge Data table, so every merge field renders as its authored fallback and you get exactly one video. Use ONLY for a one-off export (a quick preview or standalone render). For the normal publish workflow, use pipeline_set_generate_section → generate_run instead — that renders each row at each ratio and files the results in the review queue. When pipelineId is passed, the rendered video is added to the review queue automatically. Returns { status: 'running', jobId } for long renders; poll mcp_job_status until done. A queued render's nextStep is queue_qc_render; an unqueued one ends at the URL. Requires signed-in browser tab.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				templateId: {
					type: "string",
					description:
						"The saved template id to render (from template_list or editor_save_template).",
				},
				outputQuality: {
					type: "string",
					enum: ["480p", "720p", "1080p", "1440p", "4k", "auto", "project"],
					default: "1080p",
					description:
						"auto/project keep the template's native size. Ignored when width/height are given. Encoder ceiling: over 2 minutes is written at most 1080p30, h265/vp9/av1 at most 1080p; the result's width/height/frameRate are the file's, with capped and cappedReason when held.",
				},
				format: {
					type: "string",
					enum: ["mp4", "webm", "mov"],
					default: "mp4",
				},
				codec: {
					type: "string",
					enum: ["h264", "h265", "vp9", "av1"],
					description: "Video codec. Defaults to h264, or vp9 for webm.",
				},
				width: {
					type: "number",
					description:
						"Exact output width px; height follows the template's aspect ratio. Wins over outputQuality.",
				},
				height: {
					type: "number",
					description:
						"Exact output height px; width follows the template's aspect ratio.",
				},
				...exportQualityProps,
				fastExport: {
					type: "string",
					enum: ["off", "auto", "source"],
					description:
						"Copy untouched source video instead of encoding it again; same rules and result fields as editor_export_video's fastExport.",
				},
				title: {
					type: "string",
					description:
						"Clip title when addToReviewQueue is true (defaults to template name).",
				},
				pipelineId: {
					type: "string",
					description:
						"When set, the video goes to this pipeline's review queue unless addToReviewQueue is false.",
				},
				addToReviewQueue: {
					type: "boolean",
					description:
						"Explicit opt-in/out for review queue. Defaults true when pipelineId is set.",
				},
			},
			required: ["templateId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				videoUrl: { type: "string" },
				templateId: { type: "string" },
				queueItemId: { type: ["string", "null"] },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok"],
			additionalProperties: true,
		}),
	},
	{
		name: "template_render_gif",
		description:
			"Render a saved template to a short silent looping ANIMATED GIF, upload it, and return its public URL. The template variant of editor_render_gif: same compositor as the video render, so overlays, captions and the presenter all appear, and merge fields render as their authored fallbacks. Capped at 15 seconds — GIF is indexed-colour and intra-only, so a longer loop is a file nobody can post; use template_render_video for the whole thing. Range: startTime + (endTime or duration). Size: a quality tier or exact pixels (one axis is enough). Long-running — poll mcp_job_status. Returns { ok, gifUrl, templateId, startTime, endTime, durationSec, frameRate, width, height, fileSize }. NOT the QC path — use template_render_image stills for layout checks.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				templateId: {
					type: "string",
					description: "The saved template id to render a loop of.",
				},
				startTime: {
					type: "number",
					default: 0,
					description: "Seconds into the template to start the loop.",
				},
				endTime: {
					type: "number",
					description: "Seconds to end at. Wins over `duration`.",
				},
				duration: {
					type: "number",
					description:
						"Loop length in seconds when endTime is omitted (5 when both are).",
				},
				frameRate: {
					type: "number",
					enum: [8, 12, 15],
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
				hideCaptions: { type: "boolean" },
			},
			required: ["templateId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				gifUrl: { type: "string" },
				templateId: { type: "string" },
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
		name: "template_render_audio",
		description:
			"Export a saved template's audio mix (every audio track, voiceover and clip soundtrack) to a file, upload it, and return its public URL. No video is encoded, so this is fast even on a long template — useful for handing a narration track to a podcast or a music bed to another tool. Long-running — poll mcp_job_status. Returns { ok, audioUrl, templateId, format, durationSec, fileSize }. There is no size argument: audio has no pixels.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				templateId: {
					type: "string",
					description: "The saved template id to export audio from.",
				},
				format: {
					type: "string",
					enum: ["wav", "aac", "mp3", "flac", "ogg"],
					default: "wav",
				},
				sampleRate: {
					type: "number",
					enum: [44100, 48000, 96000],
					default: 48000,
				},
				bitrate: {
					type: "number",
					default: 256,
					description: "kbps, lossy formats only.",
				},
			},
			required: ["templateId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				audioUrl: { type: "string" },
				templateId: { type: "string" },
				format: { type: "string" },
				durationSec: { type: "number" },
				fileSize: { type: "number" },
			},
			required: ["ok", "audioUrl"],
			additionalProperties: true,
		}),
	},
	{
		name: "generate_videos_from_clips",
		description:
			"Render a pipeline's liked clip ideas through the Merge Data table. Sets clipMatch.expand to clips×rows, so each liked clip renders against every row (one blank row = one video per clip) at every size the group assigns; the clip fills the bound media field (usually CLIP_SRC) whose cell holds no URL. Needs the group's templatesByRatio first. Captions and presenters come from the template. Resolution follows bulkGenerate.reframe.outputQuality. Returns { status: 'running', jobId }; poll mcp_job_status. Final result { ok, clips, count, videos: [{ title, videoUrl, queueItemId, templateId, ratioId, durationSec, width, height, quality }], nextStep }. Read action-editor://skills/clip-pipeline",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				clipIds: {
					type: "array",
					items: { type: "string" },
					description:
						"Optional liked-clip ids to generate. Omit to use the current UI selection, or all liked clips when nothing is selected.",
				},
				groupId: {
					type: "string",
					description:
						"Template group to render. Default: selectedGroupId. A folder walks descendant videos only. CSV/clips require a video group.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				clips: {
					type: "number",
					description: "Number of source clips targeted for this run.",
				},
				count: { type: "number", description: "Number of videos produced." },
				videos: { type: "array", items: GENERATED_VIDEO },
				errors: { type: "array", items: { type: "string" } },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "videos"],
			additionalProperties: true,
		}),
	},
	{
		name: "generate_videos_from_csv",
		description:
			"Add a CSV, or a spreadsheet by fileUrl, as a new merge import on the group (earlier imports stay, unchecked), select only it, and render it. Columns match bound {{KEY}} fields by name, case- and space-insensitive; each row renders once per assigned ratio. Flat AI_* columns or one AI_STORYLINE JSON string drive per-row AI hops (AI_STORYLINE wins when it parses); the authored template still renders when hops are not ready. Resolution follows bulkGenerate.reframe.outputQuality. Returns { status: 'running', jobId }; poll mcp_job_status. Final result { ok, count, videos: [{ title, videoUrl, queueItemId, templateId, ratioId, durationSec, width, height, quality }], nextStep }. Read action-editor://skills/publish-workflow",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				csv: {
					type: "string",
					description:
						"CSV text to add as a new merge import (selected only for this run). Omit csv and fileUrl to render the checked imports as they already stand.",
				},
				fileUrl: {
					type: "string",
					description:
						"Instead of csv: a CSV, TSV or Excel file's https address (a file's url from folder_browse or the pipeline's selectedFiles). Cells come in as Excel shows them; rows hidden in Excel are left out.",
				},
				fileName: {
					type: "string",
					description: "With fileUrl: the file's name, when the address does not end in .xlsx, .xls or .csv.",
				},
				sheet: {
					type: "string",
					description: "With fileUrl: the sheet to import. Default: the first sheet with rows.",
				},
				fromRow: { type: "number" },
				toRow: { type: "number" },
				groupId: {
					type: "string",
					description:
						"Template group to render. Default: selectedGroupId. A folder walks descendant videos only. CSV/clips require a video group.",
				},
			},
			required: ["pipelineId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				count: { type: "number" },
				videos: { type: "array", items: GENERATED_VIDEO },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "videos"],
			additionalProperties: true,
		}),
	},
	{
		name: "generate_run",
		description:
			"Render the Merge Data rows of the selected group (or groupId / groupIds / slots). mode all unless the user named one row ('one' + fromRow) or a range ('range', fromRow..toRow, 1-based). Each row makes one video per template the group assigns (rows × ratios); reframe.targetRatios is ignored. A blank cell keeps the authored fallback, ignored rows are skipped, no merge fields = one video per size. A folder id renders its descendant videos. Fails if a video group has no template. importIds renders past imports for this run only. Returns { status: 'running', jobId }; poll mcp_job_status, whose result carries videos[].queueItemId and nextStep. Read action-editor://skills/publish-workflow",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				mode: { type: "string", enum: ["all", "one", "range"] },
				fromRow: { type: "number" },
				toRow: { type: "number" },
				groupId: {
					type: "string",
					description:
						"Template group to render. Default: selectedGroupId. A folder walks descendant videos only. CSV/clips require a video group. Ignored when `slots` or `groupIds` is set.",
				},
				slots: {
					type: "array",
					description:
						"Explicit (group, ratio) slots to render. When set, selectedGroupId is ignored.",
					items: {
						type: "object",
						properties: {
							groupId: { type: "string" },
							ratioId: { type: "string" },
						},
						required: ["groupId", "ratioId"],
					},
				},
				groupIds: {
					type: "array",
					items: { type: "string" },
					description:
						"Render every assigned slot on these groups. Ignored when `slots` is set.",
				},
				narrateSlides: {
					type: "boolean",
					description:
						"After loading each slideshow instance, speak the slides with Kokoro or a clone voice before export. Karaoke word highlighting follows the pipeline setting, or the slide plan when it asked for karaoke.",
				},
				voiceId: {
					type: "string",
					description: "Kokoro or clone voice id. Omit for the slide plan or kit voice, else af_heart.",
				},
				importIds: {
					type: "array",
					items: { type: "string" },
					description:
						"Generate these merge imports for this run only. Omit to use the group's checked imports. Read ids from pipeline_get_settings → bulkGenerate.groups[].mergeImports.",
				},
			},
			required: ["pipelineId", "mode"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				mode: { type: "string" },
				count: { type: "number" },
				videos: { type: "array", items: GENERATED_VIDEO },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "videos"],
			additionalProperties: true,
		}),
	},
	{
		name: "generate_social_meta",
		description:
			"PUBLISH WORKFLOW: Generate platform-specific social copy for a review-queue item after queue_qc_render (title, description, hashtags, CTA). Use queueItemId from the prior result. Honors pipeline AI settings and required-text rules. Saves the copy on the clip in layers: General, plus a platform's own text where it differs; a person's own platform or account text is kept. With platforms on a clip that already has text, only those platforms' layers are rewritten. Returns { ok, queueItemId, platforms, socialMeta, nextStep } where nextStep → queue_approve, once the user approves the clip. Do not call queue_auto_schedule when After videos is Leave in review. Read action-editor://skills/publish-workflow.",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				queueItemId: { type: "string" },
				platforms: {
					type: "array",
					items: { type: "string" },
					description: "e.g. ['tiktok','instagram','youtube']",
				},
			},
			required: ["queueItemId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				queueItemId: { type: "string" },
				platforms: { type: "array", items: { type: "string" } },
				socialMeta: { type: "object", additionalProperties: true },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "queueItemId"],
			additionalProperties: true,
		}),
	},
];
