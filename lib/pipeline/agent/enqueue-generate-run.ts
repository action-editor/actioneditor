/**
 * Enqueue generate_run against explicit (group, ratio) slots.
 */

import type { GenerateSlot } from "@/lib/bulk-generate/generate-selection";
import type { BulkGenerateConfig } from "@/lib/bulk-generate/types";
import type { SupabaseService } from "@/lib/mcp/types";
import { generateSlotsForReadyGroups } from "./ready-to-generate";

/** Only groups minted this wake — not every historical idea_* / slice_*. */
export function autoGenerateGroupIds(
	sliceGroupIds: Iterable<string>,
	ideaGroupIds: Iterable<string> = [],
): string[] {
	const ids = new Set<string>();
	for (const id of sliceGroupIds) {
		if (id) ids.add(id);
	}
	for (const id of ideaGroupIds) {
		if (id) ids.add(id);
	}
	return [...ids];
}

export async function enqueueGenerateRun(opts: {
	supabase: SupabaseService;
	userId: string;
	pipelineId: string;
	slots: GenerateSlot[];
	narrateSlides?: boolean;
	voiceId?: string;
}): Promise<string | undefined> {
	if (opts.slots.length === 0) return undefined;
	const args: Record<string, unknown> = {
		pipelineId: opts.pipelineId,
		mode: "all",
		slots: opts.slots,
		__background: true,
		__workerOnly: true,
		preferContainer: true,
		__priority: 0,
	};
	if (opts.narrateSlides === true) args.narrateSlides = true;
	if (opts.voiceId) args.voiceId = opts.voiceId;
	const { data } = await opts.supabase
		.from("mcp_jobs")
		.insert({
			user_id: opts.userId,
			tool: "generate_run",
			args,
			status: "pending",
			attempts: 0,
		})
		.select("id")
		.maybeSingle();
	return data?.id ? (data.id as string) : undefined;
}

export function slotsForAutoGenerate(
	config: BulkGenerateConfig,
	sliceGroupIds: Iterable<string>,
	ideaGroupIds: Iterable<string> = [],
): GenerateSlot[] {
	return generateSlotsForReadyGroups(
		config,
		autoGenerateGroupIds(sliceGroupIds, ideaGroupIds),
	);
}
