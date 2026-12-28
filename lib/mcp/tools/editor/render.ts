/**
 * editor_* tools that render, export and save: preview, GIF, video, audio, export sources,
 * save template. Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import { NEXT_STEP_SCHEMA, type ToolDef } from "../../types";
import { exportQualityProps } from "../video-format";
import { browserResult } from "./shared";

export const editorRenderTools: ToolDef[] = [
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
				...exportQualityProps,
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
];
