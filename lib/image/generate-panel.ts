/**
 * Editor Generate Image window: prompt checks, history, and worker dispatch.
 */

import { dispatchBrowserJob } from "@/lib/mcp/relay";
import type { SupabaseService } from "@/lib/mcp/types";
import { McpToolError } from "@/lib/mcp/types";
import { LANDS_ON_CLIP_ARG } from "@/lib/mcp/workflow";
import { runningComposeHandle, snapComposeSize } from "./compose";
import {
	assertGeneratePrompt,
	clampGenerateCount,
	GENERATE_PANEL_MAX_COUNT,
	type GeneratedStill,
	keptStillsFromResult,
	parseGenerateShape,
} from "./gen";
import { seedFrom } from "./seed";
import { parseGeneratedSaveTo } from "../storage/generated-save-to";
import {
	listGeneratePromptHistory,
	type PromptHistoryRow,
	recordGeneratePrompt,
} from "./generate-history";

export {
	GENERATE_PANEL_MAX_COUNT,
	assertGeneratePrompt,
	keptStillsFromResult,
	listGeneratePromptHistory,
	parseGenerateShape,
	recordGeneratePrompt,
	type GeneratedStill,
	type PromptHistoryRow,
};

export type GeneratePanelJob =
	| { status: "running"; jobId: string; url: null }
	| {
			status: "done";
			jobId?: string;
			url: string | null;
			kept: GeneratedStill[];
	  };

export function generateHttpStatus(err: unknown): number {
	if (err instanceof McpToolError) return err.status;
	return 400;
}

export async function startGenerateStill(opts: {
	supabase: SupabaseService;
	userId: string;
	prompt: unknown;
	style?: unknown;
	shape?: unknown;
	width?: unknown;
	height?: unknown;
	count?: unknown;
	/** The seed to draw with; blank for a new random one. */
	seed?: unknown;
	projectId?: unknown;
	folderId?: unknown;
	/** The panel's "Save to" pick; the job files the result there (lib/storage/generated-save-to.ts). */
	saveTo?: unknown;
	removeBackground?: boolean;
	/** Made for a clip of the open edit, which gets it by itself (lib/mcp/workflow.ts LANDS_ON_CLIP_ARG). */
	landsOnClip?: boolean;
}): Promise<GeneratePanelJob> {
	const saveTo = parseGeneratedSaveTo(opts.saveTo);
	const prompt = assertGeneratePrompt(String(opts.prompt ?? ""));
	const style = typeof opts.style === "string" ? opts.style.trim() : "";
	const shape = parseGenerateShape(opts.shape);
	const width = Number(opts.width);
	const height = Number(opts.height);
	const size =
		Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
			? snapComposeSize(width, height)
			: null;
	const count = Math.min(
		GENERATE_PANEL_MAX_COUNT,
		clampGenerateCount(opts.count, 1),
	);
	const seed = seedFrom(opts.seed);
	const projectId =
		typeof opts.projectId === "string" && opts.projectId.trim()
			? opts.projectId.trim()
			: null;
	const folderId =
		typeof opts.folderId === "string" && opts.folderId.trim()
			? opts.folderId.trim()
			: null;

	await recordGeneratePrompt({
		supabase: opts.supabase,
		userId: opts.userId,
		projectId,
		prompt,
		style,
		shape,
		count,
	});

	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "editor_generate_image",
		args: {
			prompt,
			...(style ? { style } : {}),
			shape,
			...(size ? { width: size.width, height: size.height } : {}),
			count,
			...(seed ? { seed } : {}),
			provider: "comfy",
			requireFace: false,
			preferContainer: true,
			...(projectId ? { projectId } : {}),
			...(folderId ? { folderId } : {}),
			...(saveTo ? { saveTo } : {}),
			...(opts.removeBackground ? { removeBackground: true } : {}),
			...(opts.landsOnClip ? { [LANDS_ON_CLIP_ARG]: true } : {}),
		},
		handoff: true,
	});
	const running = runningComposeHandle(result);
	if (running) return { status: "running", jobId: running.jobId, url: null };
	const kept = keptStillsFromResult(result);
	return {
		status: "done",
		url: kept[0]?.url ?? null,
		kept,
	};
}
