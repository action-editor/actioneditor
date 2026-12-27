/**
 * editor_* tools that generate or compare pictures and meshes, and replay a generation. Joined
 * into editorTools by lib/mcp/tools/editor.ts.
 */
import { McpToolError, NEXT_STEP_SCHEMA, type ToolDef } from "../../types";
import {
	ACCOUNT_INPUT_ARG,
	ACCOUNT_MODEL_ARG,
	ACCOUNT_PROVIDER_IDS,
} from "../../account-provider";
import { browserResult } from "./shared";

export const editorGenerationTools: ToolDef[] = [
	{
		name: "editor_generate_image",
		description:
			"Generate stills from a text prompt (same flow as the editor Generate Image window). Qwen-Image draws them on a ComfyUI box and the job waits for one; nothing is drawn in the browser tab, and a plan without AI generation is refused once its credits are spent. It draws from the prompt alone: to change a picture you already have, use editor_compose_image with that picture in images. The nudity check (Marqo NSFW 384) gates every keeper before upload and child-related prompts are rejected. Keepers land in this MCP account's My Files; pass projectId only to also file a project copy. Use a kept url as startFrameUrl / endFrameUrl on avatar_expand_clip, or walk it with editor_animate_scene. Returns { kept:[{ mediaId, url, face, body, nsfw, storage }], discarded:[{ reason }] }. Read action-editor://skills/template-authoring",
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
						"true: the person's own GPU also puts the first still on the open edit's timeline (result.added). A cloud box never does: follow nextStep.",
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
			const { dispatchBrowserJob, userBrowserAiPreference, userTabCanRun } = await import("../../relay");
			const { parseThreeWay } = await import("../../where-work-runs");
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
			"Turn a product still into a textured packshot GLB on the cloud worker: Real-ESRGAN 4× (or 2×) the source still when it is under 1536px on the long side, a plain-backdrop cutout (a busy photo is redrawn on a plain backdrop first), then TRELLIS (256³ mesh, vertex colours baked to a 2048 base-colour atlas, no metal/roughness maps). Already-sharp stills skip the upscale. No Mixamo, no face morphs, no walk cycle. Pass `image` plus `objectId` (existing) or `name` (create). Set `clearGlass` for bottles/jars/clamshells — that runs a locked klein compose opaque stand-in first (cylinder + label, not real glass), then the same upscale. Set `watertight` to cap small cracks with new faces; a missing back is closed later by the solidify pass (guesses unseen sides). On this site's GPU box it refuses until comfy_trellis is downloaded (and comfy_image_edit when clearGlass). Where it runs follows Where work runs → Product 3D: with My Hugging Face ahead of the site (or runOn: hf), the job is held for a tab of the person's, which makes the model with the same TRELLIS steps on their own Hugging Face (about a minute of their GPU time) and saves the .glb to a folder of their own storage; Action Editor must be open. Next: editor_add_object3d. Poll with mcp_job_status.",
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
];
