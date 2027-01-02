import { featurePasses, isComfyTool } from "@/lib/fleet/features";
import { familyFromTag, type ImageFamily, machineFamily } from "@/lib/fleet/image-family";
import { PRESENCE_WINDOW_MS, type MachineView } from "@/lib/fleet/types";
import { namesWorkflowSpace } from "@/lib/fleet/workflow-stamp";
import { maxWorkerContexts } from "@/lib/mcp/editor-session-lifecycle";
import { isPipelineRenderTool } from "@/lib/pipeline/agent/render-tools";

/** Image tags for the browser video editor. Distinct from clore-sha-*. */
export const BROWSER_EDITOR_IMAGE_PREFIX = "browser-editor";

/**
 * The in-Chrome language model an editor box runs, picked at boot from its
 * GPU (`workers/ai-image-video/src/llm-tier.mjs`): the 9B on a 12 GB card with f16,
 * the 4B on 6 GB, Qwen 3 0.6B below that or without a WebGPU adapter (the
 * `gemma270m` tier, named for the model it ran before Gemma was removed).
 */
export type EditorTier = "qwen9b" | "qwen4b" | "gemma270m";
export const EDITOR_TIERS: readonly EditorTier[] = ["qwen9b", "qwen4b", "gemma270m"];

export function parseEditorTier(raw: unknown): EditorTier | null {
	const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return (EDITOR_TIERS as readonly string[]).includes(s) ? (s as EditorTier) : null;
}

/** What the family predicates read. Rows from before the column fall back to the tag. */
export type FamilyMachine = Pick<MachineView, "imageTag"> &
	Partial<Pick<MachineView, "imageFamily" | "llmTier" | "features">>;

/** The Chrome editor image (any tier). Not the vision image. */
export function isEditorFamily(machine: FamilyMachine): boolean {
	return machineFamily(machine) === "browser-editor";
}

/** The vision image: Qwen3-VL, the appearance index, CPU whisper and translation. No Chrome editing. */
export function isVisionFamily(machine: FamilyMachine): boolean {
	return machineFamily(machine) === "vision";
}

/**
 * The tier an editor box runs: what it reported, else the model it has
 * proven, else what its tag implied before the probe existed. Null off the
 * editor family.
 */
export function editorTier(machine: FamilyMachine): EditorTier | null {
	if (!isEditorFamily(machine)) return null;
	const reported = parseEditorTier(machine.llmTier);
	if (reported) return reported;
	// The pre-merge light image cannot run the 9B whatever a stale capability row says.
	if (isLightBrowserEditorTag(machine.imageTag)) return "gemma270m";
	const f = machine.features ?? {};
	if (f.llm_qwen9b === "pass") return "qwen9b";
	if (f.llm_qwen4b === "pass") return "qwen4b";
	if (f.llm_gemma270m === "pass") return "gemma270m";
	return "qwen9b";
}

/**
 * An editor that runs the full job list: Qwen 9B or 4B, Chatterbox,
 * language work, Whisper tabs, the vision backup. Replaces `isQwen9bEditorTag`.
 */
export function isFullEditor(machine: FamilyMachine): boolean {
	return isEditorFamily(machine) && editorTier(machine) !== "gemma270m";
}

/** The gemma270m tier (Qwen 3 0.6B): edit and export only. Below the 3B language floor. */
export function isLightEditor(machine: FamilyMachine): boolean {
	return isEditorFamily(machine) && editorTier(machine) === "gemma270m";
}

const TIER_RANK: Record<EditorTier, number> = { qwen9b: 0, qwen4b: 1, gemma270m: 2 };

/** Lower is better: 9B before 4B before the 0.6B tier. */
export function editorTierRank(machine: FamilyMachine): number {
	const tier = editorTier(machine);
	return tier ? TIER_RANK[tier] : 9;
}

/**
 * Chrome edit, export, clip ideas, and the social-copy step of publish.
 * Comfy, SVG, transcription, and layout QC stay on their own machines.
 * queue_approve / queue_schedule / queue_post_now run on the server and post
 * through the accounts already connected to the user.
 */
const LANGUAGE = new Set([
	"clip_generate_ideas",
	"generate_social_meta",
]);

const VOICE = new Set([
	"ai_create_cloned_voice",
	"ai_preview_voice",
]);

/** Canvas work that is not named editor_*. Both editor images run these. */
const CANVAS = new Set([
	"set_build_tour",
	"template_author",
	"template_component_insert",
	"avatar_assemble_in_editor",
]);

const EXPORT = new Set([
	"editor_begin",
	"template_render_video",
	"template_render_image",
	"template_render_gif",
	"template_render_audio",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"queue_render_frames",
	"editor_export_video",
	"editor_export_audio",
	"editor_render_gif",
	"editor_render_preview",
	"editor_prepare_export_sources",
]);

/** Renders and exports. They hold Chrome's GPU memory for the whole file. */
export function isBrowserEditorExportTool(tool: string | null | undefined): boolean {
	return typeof tool === "string" && EXPORT.has(tool);
}

export function isBrowserEditorImageTag(tag: string | null | undefined): boolean {
	return (tag ?? "").trim().toLowerCase().startsWith(BROWSER_EDITOR_IMAGE_PREFIX);
}

/**
 * The vision 3060. Qwen3-VL stays loaded for layout QC, understand, and the
 * vision index. Translation (opus-mt / M2M100, CPU) and transcription (Whisper small,
 * CPU) run here too. Chrome does not. Edits and renders stay on the
 * browser-editor boxes.
 */
export function isVisionBrowserEditorTag(tag: string | null | undefined): boolean {
	return (tag ?? "").trim().toLowerCase().startsWith("browser-editor-vision");
}

export function browserEditorModelReady(machine: Pick<MachineView, "features">): boolean {
	return (
		featurePasses(machine, "llm_qwen9b") ||
		featurePasses(machine, "llm_qwen4b") ||
		featurePasses(machine, "llm_gemma270m")
	);
}

/** The Chrome editor image. The vision image is not one: it never edits. */
export function isBrowserEditorReplica(machine: FamilyMachine): boolean {
	return isEditorFamily(machine);
}

function usesCloneVoice(args?: Record<string, unknown> | null): boolean {
	if (!args) return false;
	const ids: string[] = [];
	if (typeof args.voiceId === "string") ids.push(args.voiceId);
	if (Array.isArray(args.voiceIds)) {
		for (const id of args.voiceIds) {
			if (typeof id === "string") ids.push(id);
		}
	}
	if (Array.isArray(args.cast)) {
		for (const member of args.cast) {
			if (member && typeof member === "object" && "voiceId" in member) {
				const voiceId = (member as { voiceId?: unknown }).voiceId;
				if (typeof voiceId === "string") ids.push(voiceId);
			}
		}
	}
	return ids.some((id) => id.startsWith("clone:"));
}

/** Full browser editor only. The light image has no JoyVASA or Chatterbox. */
export function isFullEditorOnlyTool(
	tool: string | null | undefined,
	args?: Record<string, unknown> | null,
): boolean {
	if (isChromeImageGen(tool, args)) return true;
	if (tool === "editor_generate_portrait") return true;
	if (tool === "ai_load_model") {
		const category = String(args?.category ?? "");
		// txt2img warms nothing now (lib/mcp/ai-load-plan.ts); it stays here because the database restates this list.
		return category === "txt2img" || category === "talkingPortrait";
	}
	if (tool === "ai_create_cloned_voice" || tool === "ai_preview_voice") return true;
	return usesCloneVoice(args);
}

/**
 * Speech with a built-in voice. The voice engine (Kokoro) runs on a processor, so somebody's own CPU
 * Space makes it for them and for HighLevel workflows (scheduler.ts). A cloned voice needs a graphics card.
 */
export function isBuiltInVoiceJob(tool: string | null | undefined, args?: Record<string, unknown> | null): boolean {
	return tool === "ai_preview_voice" && !usesCloneVoice(args);
}

/**
 * Speech that a machine without a graphics card can see to: a built-in voice, and for a HighLevel workflow's
 * Space a cloned one too, alone or over the slides of a pipeline's run. Its page sends that to Hugging Face's
 * cards, with the sign-in of the workflow's own account (packages/actioneditor-editor/services/studio-voice.ts).
 */
export function isCardlessVoiceJob(tool: string | null | undefined, args?: Record<string, unknown> | null): boolean {
	if (isBuiltInVoiceJob(tool, args)) return true;
	return typeof tool === "string" && (tool === "ai_preview_voice" || isPipelineRenderTool(tool)) && namesWorkflowSpace(args);
}

/**
 * The in-browser animation (a camera move over a still) asked for by name.
 * Kept on the full editor image, as it always was. A picture named chrome is
 * matched too, though none is made: its in-tab engine, SD-Turbo, was removed
 * 2026-11-21 and the relay resolves every picture to Comfy. The database
 * restates this rule, so it changes there first.
 */
export function isChromeImageGen(
	tool: string | null | undefined,
	args?: Record<string, unknown> | null,
): boolean {
	if (tool !== "editor_generate_image" && tool !== "editor_animate_image") return false;
	return String(args?.provider ?? "").trim().toLowerCase() === "chrome";
}

export function isBrowserEditorTool(
	tool: string | null | undefined,
	args?: Record<string, unknown> | null,
): boolean {
	if (typeof tool !== "string" || !tool) return false;
	if (isChromeImageGen(tool, args)) return true;
	if (isComfyTool(tool)) return false;
	if (tool === "queue_qc_render" || tool === "media_understand") return false;
	if (tool === "ai_load_model") return true;
	if (LANGUAGE.has(tool) || EXPORT.has(tool) || VOICE.has(tool) || CANVAS.has(tool)) {
		return true;
	}
	return tool.startsWith("editor_");
}

/** Work only a Chrome page runs: transcripts, language, voice, edits and exports. Comfy, SVG and the compare are not. */
const CHROME_PAGE_TOOLS: ReadonlySet<string> = new Set([
	"source_transcribe",
	"project_transcribe",
	"clip_generate_ideas",
	"generate_social_meta",
	"ai_create_cloned_voice",
	"ai_preview_voice",
	"editor_begin",
	"template_render_video",
	"template_render_image",
	"template_render_gif",
	"template_render_audio",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"queue_render_frames",
	"editor_export_video",
	"editor_export_audio",
	"editor_render_gif",
	"editor_render_preview",
	"editor_prepare_export_sources",
	"template_author",
	"set_build_tour",
	"template_component_insert",
	"avatar_assemble_in_editor",
	"ai_load_model",
]);

export function isChromePageTool(tool: string): boolean {
	if (isComfyTool(tool)) return false;
	if (tool === "editor_add_svg" || tool === "editor_compare_media") return false;
	return CHROME_PAGE_TOOLS.has(tool) || tool.startsWith("editor_");
}

/**
 * A ready browser-editor replica takes edit, clip ideas, export, social copy,
 * and voice clones. The full image is preferred over the light image.
 * A Comfy box does not take these jobs —
 * but that is because of its image, not its provider: a Clore box running
 * browser-editor counts here like any other.
 */
export function browserEditorReplicaReady(
	machines: MachineView[],
	now: number,
): boolean {
	return machines.some(
		(m) =>
			isBrowserEditorReplica(m) &&
			m.enabled &&
			m.status === "ready" &&
			now - m.lastSeenAt <= PRESENCE_WINDOW_MS &&
			browserEditorModelReady(m),
	);
}

/** The pre-merge light image's tag. A merged image reports its tier instead. */
export function isLightBrowserEditorTag(tag: string | null | undefined): boolean {
	return (tag ?? "").trim().toLowerCase().includes("browser-editor-light");
}

/**
 * @deprecated Tag-only. Use `isFullEditor(machine)`, which also reads the
 * reported tier and the family column.
 */
export function isQwen9bEditorTag(tag: string | null | undefined): boolean {
	return (
		isBrowserEditorImageTag(tag) &&
		!isLightBrowserEditorTag(tag) &&
		!isVisionBrowserEditorTag(tag)
	);
}

export function editorReplicaUp(machine: MachineView, now: number): boolean {
	return (
		isEditorFamily(machine) &&
		machine.enabled &&
		machine.status === "ready" &&
		now - machine.lastSeenAt <= PRESENCE_WINDOW_MS &&
		browserEditorModelReady(machine)
	);
}

/** The best ready editor: 9B, then 4B, then the 0.6B tier. The vision image does not take language. */
export function readyBrowserEditor(
	machines: MachineView[],
	now: number,
): MachineView | null {
	const ready = machines.filter((m) => editorReplicaUp(m, now));
	ready.sort((a, b) => editorTierRank(a) - editorTierRank(b));
	return ready[0] ?? null;
}

/**
 * Who hosts a browser-editor box we are meeting for the first time.
 *
 * The heartbeat carries an instance id and an image tag, never a provider, so
 * the alternative to reading the id is to assume one — which is how a Clore box
 * running this image ended up in the table labelled `salad`. Clore ids are
 * minted with this prefix (`lib/fleet/rent.ts`, and the re-rent cron); every
 * other box we host this image on is Salad.
 */
export function providerForInstanceId(instanceId: string): "clore" | "salad" {
	return instanceId.trim().toLowerCase().startsWith("clore-")
		? "clore"
		: "salad";
}

/**
 * Insert row for the first heartbeat of a browser-editor image.
 *
 * Unlike the other replica images, this one legitimately runs on Clore as well
 * as Salad — eligibility is keyed on the image tag, not the provider — so the
 * provider has to be read rather than assumed.
 */
export function browserEditorReplicaInsert(
	instanceId: string,
	imageTag: string | null,
	nowIso: string,
	/** RAM the box reported on this first heartbeat, when it reported any. */
	ramGb?: number | null,
	/** The family the heartbeat reported; the tag decides for older images. */
	family?: ImageFamily | null,
): Record<string, unknown> | null {
	const resolved = family ?? familyFromTag(imageTag);
	if (!instanceId || (resolved !== "browser-editor" && resolved !== "vision")) return null;
	return {
		instance_id: instanceId,
		provider: providerForInstanceId(instanceId),
		status: "ready",
		enabled: true,
		image_family: resolved,
		// This image never installs Comfy, so Chromium never has to quit to hand the
		// GPU back and the box can host one profile per user it has RAM for. Seeded
		// from the box's own measurement because the scheduler may read this row
		// before the box's reported `maxContexts` lands. Heartbeat then overwrites
		// this with the number the box itself computed, so a bad seed cannot
		// outlive the first report. Raise it on one editor box and watch
		// `worker_fleet` for OOM or recycle churn before treating the formula as
		// fleet-wide.
		max_contexts: maxWorkerContexts({ ramGb }),
		ram_gb: ramGb && ramGb > 0 ? ramGb : null,
		gpu_mode: "idle",
		contexts: 0,
		image_tag: imageTag,
		notes:
			resolved === "vision"
				? "vision replica"
				: isLightBrowserEditorTag(imageTag)
					? "browser video editor light"
					: "browser video editor",
		last_seen_at: nowIso,
		updated_at: nowIso,
	};
}
