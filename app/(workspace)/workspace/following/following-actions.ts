"use server";

import { revalidatePath } from "@/src/web/cache";
import { requireSessionActionUser } from "@/lib/auth/session";
import { createFollowingForUser, deleteFollowingForUser, updateFollowingForUser } from "@/lib/following/mutations";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { FollowingInsert, FollowingUpdate } from "@/lib/types/following";

/*
 * The Following list is the signed-in user's; no argument names an install.
 * These replace experienceCreateFollowing / experienceUpdateFollowing /
 * experienceDeleteFollowing, which took an experience id first. The new names
 * give the actions new ids, so a page still running the old build gets "Failed
 * to find Server Action" instead of its experience id read as a row id or body.
 */

export async function createFollowingAction(body: FollowingInsert) {
	const { internalUserId } = await requireSessionActionUser();
	const supabase = getServiceSupabase();
	const r = await createFollowingForUser(supabase, internalUserId, body);
	if (!r.ok) {
		throw new Error(r.error);
	}
	revalidateFollowingPage();
	return { id: r.id };
}

export async function updateFollowingAction(followingId: string, body: FollowingUpdate) {
	const { internalUserId } = await requireSessionActionUser();
	const supabase = getServiceSupabase();
	const r = await updateFollowingForUser(supabase, internalUserId, followingId, body);
	if (!r.ok) {
		throw new Error(r.error);
	}
	revalidateFollowingPage();
}

export async function deleteFollowingAction(followingId: string) {
	const { internalUserId } = await requireSessionActionUser();
	const supabase = getServiceSupabase();
	const r = await deleteFollowingForUser(supabase, internalUserId, followingId);
	if (!r.ok) {
		throw new Error(r.error);
	}
	revalidateFollowingPage();
}

/** The Following page under every experience address (the app has one). */
function revalidateFollowingPage() {
	revalidatePath("/workspace/following", "page");
}
