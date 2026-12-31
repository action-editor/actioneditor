import { editorTier, type FamilyMachine } from "@/lib/fleet/browser-editor-replica";
import { isComfyTool, QWEN38_TEXT_TOOLS } from "@/lib/fleet/features";
import { machineFamily } from "@/lib/fleet/image-family";
import { TRANSLATE_TOOL } from "@/lib/fleet/machine-translate";
import { OWN_GPU_IMAGE_TAG } from "@/lib/fleet/own-gpu";
import { OWN_MACHINE_TOOLS } from "@/lib/fleet/own-machine-index";
import { OWN_MACHINE_STUDIO_TOOLS } from "@/lib/fleet/own-machine-studio";
import { SALAD_TRANSCRIBE_TOOLS } from "@/lib/fleet/transcribe-replica";

/**
 * Oldest pending rows of one task type. The unfiltered scan used to take 200
 * of every tool, so a transcription backlog hid newer Comfy and editor jobs.
 */
export const PENDING_SCAN_LIMIT = 100;

/** Unclassified boxes still see a mixed window. Classified boxes do not. */
export const PENDING_SCAN_UNFILTERED_LIMIT = 200;

/**
 * ComfyUI work and the sidecars that stay on that image. media_understand and
 * queue_qc_render are omitted: claiming them calls switchToLlm and the box
 * gets stuck out of ComfyUI.
 */
export const COMFY_PENDING_TOOLS = [
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_image",
	"editor_generate_mesh",
	"editor_generate_product_mesh",
	"editor_animate_scene",
	"editor_upscale_video",
	"editor_interview",
	"set_generate_room",
	"object_bake_blender",
	"object_edit_mesh",
	"editor_compare_media",
] as const;

/**
 * Qwen3-VL (understand + layout QC) and the CPU appearance index. Kept off
 * the Comfy scan: understand/QC switch the GPU to llama-server, and the
 * index weights are not on those boxes.
 */
export const VISION_PENDING_TOOLS = [
	"media_understand",
	"queue_qc_render",
	"source_index_vision",
	"source_index_segments",
	"source_search_vision",
	// Scene captions for search: Qwen3-VL, like understand.
	"source_index_moments",
	// Who is talking: sherpa-onnx on the CPU, only on a box reporting `speakers`.
	"source_index_speakers",
	// Card meaning vectors. Named here only because the lanes SQL
	// (supabase/schema.sql mcp_job_lane_for) puts the tool in vision_index,
	// and a lane's machines and their scans must agree (test/job-lanes.test.ts).
	// No box ever runs one: the relay stamps every card job `__tabOnly`, which
	// the pending route shows to no machine, and the scheduler hands none out.
	"source_embed_cards",
] as const;

/**
 * Understand and layout QC run on the Salad `vision` image. The `browser-editor`
 * image runs Qwen 3.5 in Chrome and takes them only as the stamped backup
 * (editor-vision-fallback.ts). A Clore 3090 with qwen3vl-8b on disk is the
 * fallback while no vision box is up (scheduler.ts `cloreVisionFallback`).
 */
export function isVisionBoxTool(tool: string): boolean {
	return (VISION_PENDING_TOOLS as readonly string[]).includes(tool);
}

/**
 * The vision_index lane's tools (lib/mcp/job-lanes.ts, and the lanes SQL in
 * supabase/schema.sql that names the same four). The first three are the CPU
 * index on a box, not Qwen3-VL understand or layout QC. Card meaning vectors
 * (`source_embed_cards`) keep the lane's name only: they run in a tab of the
 * person's own and nowhere else: the relay stamps every one `__tabOnly`
 * and the scheduler gives none to a machine (visionToolOnThisMachine).
 */
export const VISION_INDEX_TOOLS = [
	"source_index_vision",
	"source_index_segments",
	"source_search_vision",
	"source_embed_cards",
] as const;

export function isVisionIndexTool(tool: string): boolean {
	return (VISION_INDEX_TOOLS as readonly string[]).includes(tool);
}

/**
 * Language prompts the vision 3060 must not take. The Qwen 3.5 9B editor
 * polls clip ideas and social copy on its own scan.
 */
export const BROWSER_EDITOR_LLM_TOOLS = QWEN38_TEXT_TOOLS;

/** Editing work that is not named editor_*. editor_* is a separate prefix scan. */
export const BROWSER_EDITOR_NAMED_EDIT_TOOLS = [
	"set_build_tour",
	"template_author",
	"template_component_insert",
	"avatar_assemble_in_editor",
	"template_render_video",
	"template_render_image",
	"template_render_gif",
	"template_render_audio",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"queue_render_frames",
	"ai_create_cloned_voice",
	"ai_preview_voice",
	"ai_load_model",
] as const;

/**
 * Edit tools the person's tab runs, and a machine only for an edit it holds. The browser-editor scan
 * returns one when it names an edit, so the machine opens that edit's page again and the page runs
 * it (app/api/worker/pending pinnedSessionIds). Without an edit it stays the tab's, as the database
 * has it (mcp_job_runner_kinds_for).
 */
export const BROWSER_EDITOR_SESSION_TOOLS = ["template_component_save"] as const;

/** Whether the browser-editor scan keeps this row: a BROWSER_EDITOR_SESSION_TOOLS job only with its edit named. */
export function editorScanKeepsRow(row: { tool?: unknown; args?: unknown }): boolean {
	if (!(BROWSER_EDITOR_SESSION_TOOLS as readonly unknown[]).includes(row.tool)) return true;
	const sessionId = (row.args as Record<string, unknown> | null | undefined)?.__sessionId;
	return typeof sessionId === "string" && sessionId.trim() !== "";
}

/**
 * editor_* rows the browser-editor scan must skip. editor_generate_image stays
 * visible: provider=chrome runs on this image, provider=comfy on the 3090.
 */
export function editorToolsHeldByComfy(): string[] {
	return [
		...COMFY_PENDING_TOOLS.filter(
			(tool) =>
				tool !== "editor_generate_image" &&
				(tool.startsWith("editor_") || isComfyTool(tool)),
		),
		"editor_interview",
	];
}

export type PendingScan =
	| { kind: "tools"; tools: readonly string[] }
	| { kind: "editor" }
	| { kind: "all" };

/**
 * Task-type scans for one polling box. Each scan is limited on its own, so a
 * transcription backlog cannot fill the window.
 *
 * The ai-image-video image sees ComfyUI work. A browser-editor image sees
 * transcription, editing, social copy, and auto clip ideas; on the 0.6B tier
 * it sees editing, plus the clip ideas and social copy a HighLevel workflow's
 * key answers (below the 3B language floor, no Whisper tabs). `workflow`: a
 * machine of a HighLevel workflow's also sees translations, which are stamped
 * for it (machine-translate.ts). The
 * vision image sees vision jobs, never transcription or Chrome editing. A
 * Salad transcription image sees only transcription. A user's own GPU
 * machine sees its Comfy tools less mesh and Blender. Anything else keeps the mixed window.
 */
export function pendingScansForMachine(machine: FamilyMachine, opts: { userOwned?: boolean; workflow?: boolean } = {}): PendingScan[] {
	const family = machineFamily(machine);
	const translate = opts.workflow ? [TRANSLATE_TOOL] : [];
	if (family === "vision") {
		return [
			{ kind: "tools", tools: VISION_PENDING_TOOLS },
		];
	}
	if (family === "browser-editor") {
		if (editorTier(machine) === "gemma270m") {
			// Clip ideas and social copy that a key answers, or the 4B on the machine's processor, need only
			// the page (scheduler.ts keyedPageLanguageJob); the scheduler hands this tier no other of them.
			// A person's own Space also sees their rooms and bakes: it may have Blender (studio-space-blender.md
			// stage 4; the scheduler hands one over only when it reports comfy_set_cuboid).
			// It also transcribes its owner's files (scheduler.ts ownLightTakesTranscript): its page loads Whisper.
			const blender = opts.userOwned ? ["set_generate_room", "object_bake_blender", "object_edit_mesh"] : [];
			const scans: PendingScan[] = [{ kind: "tools", tools: ["generate_social_meta", "clip_generate_ideas", ...translate, ...blender] }, { kind: "editor" }];
			// And the index, who-is-talking or ask its owner sent to it by name (own-machine-index.ts);
			// the scheduler hands over only a job stamped for this machine.
			return opts.userOwned
				? [{ kind: "tools", tools: SALAD_TRANSCRIBE_TOOLS }, { kind: "tools", tools: [...OWN_MACHINE_TOOLS, ...OWN_MACHINE_STUDIO_TOOLS] }, ...scans]
				: scans;
		}
		return [
			{ kind: "tools", tools: SALAD_TRANSCRIBE_TOOLS },
			// A person's own machine also sees what its page sends to their Hugging Face studio
			// (own-machine-studio.ts): held for this machine whatever its size (holdForOwnCloud).
			{
				kind: "tools",
				tools: [
					"generate_social_meta",
					"director_ask",
					"clip_generate_ideas",
					...translate,
					...(opts.userOwned ? OWN_MACHINE_STUDIO_TOOLS : []),
				],
			},
			// Every vision job nobody claimed in 45 s runs in this Chrome while
			// no replica answers it idle (lib/fleet/editor-vision-fallback.ts):
			// every VISION_PENDING_TOOLS tool, plus the compare. Who is talking
			// loads the voice models in the page, as a tab does.
			{
				kind: "tools",
				tools: [...VISION_PENDING_TOOLS, "editor_compare_media"],
			},
			{ kind: "editor" },
		];
	}
	if (family === "ai-image-video") {
		return [{ kind: "tools", tools: COMFY_PENDING_TOOLS }];
	}
	if (family === "transcribe") {
		return [{ kind: "tools", tools: SALAD_TRANSCRIBE_TOOLS }];
	}
	const tag = (machine.imageTag ?? "").trim().toLowerCase();
	if (!tag) return [{ kind: "all" }];
	// A user's own GPU machine (lib/fleet/own-gpu.ts) takes its owner's
	// scenes and upscales. Trellis, rigging, and Blender stay on Clore.
	if (tag === OWN_GPU_IMAGE_TAG) {
		const cloreOnly = new Set([
			"editor_generate_mesh",
			"editor_generate_product_mesh",
			"set_generate_room",
			"object_bake_blender",
			"object_edit_mesh",
		]);
		return [{ kind: "tools", tools: COMFY_PENDING_TOOLS.filter((tool) => !cloreOnly.has(tool)) }];
	}
	return [{ kind: "all" }];
}

/** Whether one of these scans reads this tool. */
export function toolInScans(scans: readonly PendingScan[], tool: string): boolean {
	const named: readonly string[] = [...BROWSER_EDITOR_NAMED_EDIT_TOOLS, ...BROWSER_EDITOR_SESSION_TOOLS];
	return scans.some((scan) => {
		if (scan.kind === "all") return true;
		if (scan.kind === "tools") return scan.tools.includes(tool);
		return named.includes(tool) || (tool.startsWith("editor_") && !editorToolsHeldByComfy().includes(tool));
	});
}

/** Whether these scans bring this waiting row, however many others wait. */
export function rowInScans(scans: readonly PendingScan[], row: { tool?: unknown; args?: unknown }): boolean {
	return scans.some((scan) => toolInScans([scan], String(row.tool ?? "")) && (scan.kind !== "editor" || editorScanKeepsRow(row)));
}

/** Tag-only form for callers and tests from before the family column. */
export function pendingScansForImage(
	imageTag: string | null | undefined,
): PendingScan[] {
	return pendingScansForMachine({ imageTag: imageTag ?? null });
}

export type PendingScanRow = {
	id: string;
	queue_position: number | null;
	created_at: string;
};

/** queue_position first (nulls last), then oldest created_at. Drops duplicate ids. */
export function mergePendingScanRows<T extends PendingScanRow>(rows: T[]): T[] {
	const byId = new Map<string, T>();
	for (const row of rows) {
		if (!byId.has(row.id)) byId.set(row.id, row);
	}
	return [...byId.values()].sort((a, b) => {
		const aq = a.queue_position;
		const bq = b.queue_position;
		if (aq != null && bq != null && aq !== bq) return aq - bq;
		if (aq != null && bq == null) return -1;
		if (aq == null && bq != null) return 1;
		return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
	});
}
