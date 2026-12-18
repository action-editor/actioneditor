/**
 * Which template ids a pipeline save may add.
 *
 * Pipeline settings are trusted later: a template named on a pipeline becomes
 * readable by everyone who can open that pipeline (userCanSeeTemplate), and
 * ratio adapt rebuilds the ids it finds there. So a save must not be able to
 * name a template its writer could not already reach.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	collectPipelineTemplateIds,
	listTemplateIdsForAccessiblePipelines,
} from "@/lib/pipeline/template-media";

const IN_CHUNK = 80;

export interface TemplateRefRow {
	id: string;
	user_id: string | null;
	is_builtin: boolean | null;
	pipeline_id: string | null;
}

/**
 * Pure: may `userId` put this template on the pipeline? Built-ins and the
 * caller's own templates always; the pipeline owner's template only when it
 * already belongs to this pipeline (an editor collaborator rebuilding it).
 */
export function templateRefAllowed(
	row: TemplateRefRow,
	ctx: { userId: string; pipelineOwnerId: string | null; pipelineId: string | null },
): boolean {
	if (row.is_builtin) return true;
	if (row.user_id && row.user_id === ctx.userId) return true;
	return (
		!!ctx.pipelineId &&
		!!row.user_id &&
		row.user_id === ctx.pipelineOwnerId &&
		row.pipeline_id === ctx.pipelineId
	);
}

/**
 * Template ids the next settings add (compared with the stored ones) that the
 * caller may not reference. Ids with no row are ignored: they open nothing.
 */
export async function foreignTemplateIds(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		pipelineOwnerId: string | null;
		pipelineId: string | null;
		prevSettings: unknown;
		nextSettings: unknown;
	},
): Promise<string[]> {
	const before = new Set(collectPipelineTemplateIds(opts.prevSettings));
	const added = collectPipelineTemplateIds(opts.nextSettings).filter((id) => !before.has(id));
	if (added.length === 0) return [];

	const rows: TemplateRefRow[] = [];
	for (let i = 0; i < added.length; i += IN_CHUNK) {
		const { data, error } = await supabase
			.from("shotstack_templates")
			.select("id, user_id, is_builtin, pipeline_id")
			.in("id", added.slice(i, i + IN_CHUNK));
		if (error) throw new Error(error.message);
		rows.push(...((data ?? []) as TemplateRefRow[]));
	}
	const ctx = {
		userId: opts.userId,
		pipelineOwnerId: opts.pipelineOwnerId,
		pipelineId: opts.pipelineId,
	};
	const doubtful = rows.filter((row) => !templateRefAllowed(row, ctx));
	if (doubtful.length === 0) return [];
	// A template another pipeline already shares with the caller may move too.
	const reachable = new Set(await listTemplateIdsForAccessiblePipelines(supabase, opts.userId));
	return doubtful.filter((row) => !reachable.has(row.id)).map((row) => row.id);
}
