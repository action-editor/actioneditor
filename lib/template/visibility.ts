import type { SupabaseClient } from "@supabase/supabase-js";
import { templateIsOnAccessiblePipeline } from "@/lib/pipeline/template-media";

export const SHOTSTACK_TEMPLATE_SELECT =
	"id, user_id, name, edit, default_env, is_builtin, source_path, caption_srt_assets, kind, parent_template_id, pipeline_id, merge_row_id, template_group_id, lineage, thumbnail_url, created_at, updated_at";

const IN_CHUNK = 80;

/** PostgREST `or=` for templates the caller owns, builtins, or shared ids. */
export function shotstackVisibleOrFilter(userId: string, sharedTemplateIds: string[]): string {
	const orParts: string[] = [`user_id.eq.${userId}`, "is_builtin.eq.true"];
	for (let i = 0; i < sharedTemplateIds.length; i += IN_CHUNK) {
		const chunk = sharedTemplateIds.slice(i, i + IN_CHUNK);
		orParts.push(`id.in.(${chunk.join(",")})`);
	}
	return orParts.join(",");
}

/** Own, built-in, or on a pipeline the caller can reach. */
export async function userCanSeeTemplate(
	supabase: SupabaseClient,
	userId: string,
	template: { user_id?: string | null; is_builtin?: boolean | null },
	templateId: string,
): Promise<boolean> {
	if (template.is_builtin) return true;
	if (template.user_id === userId) return true;
	// A pipeline share reveals the templates that pipeline actually uses.
	return templateIsOnAccessiblePipeline(supabase, userId, templateId);
}
