/**
 * editor_* tools for interviews, animated scenes, saved jobs, upscaling, photos, AI Scene and AI
 * Image recipes, and the merge-row preview. Joined into editorTools by lib/mcp/tools/editor.ts.
 */
import { McpToolError, NEXT_STEP_SCHEMA, type ToolDef } from "../../types";
import {
	ACCOUNT_INPUT_ARG,
	ACCOUNT_MODEL_ARG,
	ACCOUNT_PROVIDER_IDS,
} from "../../account-provider";
import { browserResult } from "./shared";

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

export const editorRecipeTools: ToolDef[] = [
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
			const { dispatchBrowserJob } = await import("../../relay");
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
			"Author an AI Scene on the timeline: a run of AI-generated video clips (hops) that play end to end and move as one block, plus the recipe behind them (cast, stills, prompts, narration, voice). Every AI video is a scene, even a single take, so it can be extended or regenerated. set edits the recipe only; nothing renders until generate / regenerate. Cloud modes are slow and return jobs[] to poll with mcp_job_status; a local scene is done when the call returns, or says why not. Each segment is capped by its renderer (~5 s Wan, 4 s local at 12 fps), so a longer scene is more segments. Returns { ok, op, sceneId, clipIds, segments, jobs?, url? }. Read action-editor://skills/ai-content",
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
						"create/import: target video track, if nothing is on it over the scene's span; otherwise one is chosen or created.",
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
						"t2v = from the prompt; i2v = from each segment's startFrameUrl; local = a camera move over that still, drawn in the page that has the edit (seconds, no model, no graphics card, no lip-sync).",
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
			'Preview one Merge Data row on the open template, take it off again, or list the rows and their values. Pass rowId or index (1-based). Omit both to list every row; shownRow is the one on the canvas. Pass add:true with values ({ HOOK: "...", NAME: "..." }) to append a row on this template\'s group and preview it. Preview swaps the row into the canvas only; editor_save_template is refused until off:true takes it off.',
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
				off: {
					type: "boolean",
					description: "Take the shown row off: the template is on the canvas as it is without one.",
				},
				forEveryRow: {
					type: "boolean",
					description:
						"With off: what was changed while the row was shown is meant for every row. Needed only when something was.",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				shownRow: {
					type: ["object", "null"],
					description: "The row on the canvas now: { rowId, index, label }.",
					additionalProperties: true,
				},
				wentWithRow: {
					type: "array",
					items: { type: "object", additionalProperties: true },
					description:
						"With off: words or a file that were put into a clip the row fills, { clipId, text | mediaId }. They went with the row; set them again to have them without it.",
				},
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
