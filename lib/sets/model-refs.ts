/**
 * Which avatars and objects a Set may show. A walker avatar or a placement
 * names a 3D model by id, and a tour with the buyer link on serves that
 * model with no sign-in (/api/sets/<id>/file/...), so an id is saved only
 * when the person saving it may use that model, and served only when the
 * set's owner or one of its collaborators may.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getAvatarMembership } from "@/lib/avatar/access";
import { getObjectMembership } from "@/lib/object/access";
import type { PlacementKind, SetPlacement } from "./types";
import { SetAccessError } from "./access";

export interface ModelRef {
	kind: PlacementKind;
	refId: string;
}

/** True when `userId` owns the avatar/object or it is shared with them. */
export async function canUseModel(supabase: SupabaseClient, userId: string, ref: ModelRef): Promise<boolean> {
	if (!userId || !ref.refId) return false;
	const membership =
		ref.kind === "avatar"
			? await getAvatarMembership(supabase, ref.refId, userId)
			: await getObjectMembership(supabase, ref.refId, userId);
	return membership !== null;
}

/**
 * Throws a 403 SetAccessError when `userId` may not use one of `refs`.
 * Only ids that are new to the set are asked about: a collaborator's
 * placement already in the set is not the next saver's to prove.
 */
export async function assertModelRefsUsable(
	supabase: SupabaseClient,
	userId: string,
	refs: ModelRef[],
	already: ModelRef[] = [],
): Promise<void> {
	const known = new Set(already.map((r) => `${r.kind}:${r.refId}`));
	const asked = new Set<string>();
	for (const ref of refs) {
		const key = `${ref.kind}:${ref.refId}`;
		if (known.has(key) || asked.has(key)) continue;
		asked.add(key);
		if (!(await canUseModel(supabase, userId, ref))) {
			throw new SetAccessError(`You cannot use that ${ref.kind} in this set`, 403);
		}
	}
}

/** The model refs in a set's placements. */
export function placementRefs(placements: SetPlacement[]): ModelRef[] {
	return placements.map((p) => ({ kind: p.kind, refId: p.refId }));
}

/**
 * True when the set's owner, or someone the set is shared with, may use the
 * model: what a public tour may serve. Ids saved before saving was checked
 * (or by a path that does not check) are refused here.
 */
export async function setMayServeModel(
	supabase: SupabaseClient,
	set: { id: string; user_id: string },
	ref: ModelRef,
): Promise<boolean> {
	if (await canUseModel(supabase, set.user_id, ref)) return true;
	const { data: shares } = await supabase.from("set_shares").select("user_id").eq("set_id", set.id).limit(50);
	for (const share of shares ?? []) {
		const member = typeof share.user_id === "string" ? share.user_id : "";
		if (member && (await canUseModel(supabase, member, ref))) return true;
	}
	return false;
}
