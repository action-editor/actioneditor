/**
 * Whose pipeline and avatars an AI-content hop may use.
 *
 * startAiContentGeneration pins its storyline to the pipeline and writes the
 * pipeline's generation settings, and every hop reads the speaking avatar's
 * voice, talking style and stills. They took any id, so a caller could write
 * onto another user's pipeline and read another user's avatars. The pipeline
 * now needs editor access; an avatar that exists needs to be the caller's or
 * shared with them. An id with no row reads nothing and is let through.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { AvatarAccessError, getAvatarMembership } from "@/lib/avatar/access";
import { assertPipelineAccess } from "@/lib/pipeline/access";

/** Every avatar id an AI-content call names: selected, speaking, or on a line. */
export function aiContentAvatarIds(opts: {
	avatars?: ReadonlyArray<{ avatarId?: unknown }> | null;
	speakerAvatarId?: string | null;
	lines?: ReadonlyArray<{ avatarId?: unknown }> | null;
}): string[] {
	const ids = [
		...(opts.avatars ?? []).map((a) => a?.avatarId),
		opts.speakerAvatarId,
		...(opts.lines ?? []).map((l) => l?.avatarId),
	];
	return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim()))];
}

export async function assertAiContentInputsAccess(
	supabase: SupabaseClient,
	opts: { userId: string; pipelineId: string | null; avatarIds: readonly string[] },
): Promise<void> {
	if (opts.pipelineId) await assertPipelineAccess(supabase, opts.pipelineId, opts.userId, "editor");
	for (const avatarId of opts.avatarIds) {
		const { data } = await supabase.from("user_avatars").select("id").eq("id", avatarId).maybeSingle();
		if (!data) continue;
		if (!(await getAvatarMembership(supabase, avatarId, opts.userId))) {
			throw new AvatarAccessError("Avatar not found", 404);
		}
	}
}
