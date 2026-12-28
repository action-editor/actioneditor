import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { askedAgain } from "@/lib/supabase/ask-again";
import {
	type StorylineLayout,
	parseSelectedMap,
	parseStorylineLayout,
} from "./draft";

export type StorylineRole = "owner" | "editor" | "user";

export class StorylineAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "StorylineAccessError";
		this.status = status;
	}
}

const ROLE_RANK: Record<StorylineRole, number> = {
	user: 1,
	editor: 2,
	owner: 3,
};

export function storylineRoleSatisfies(
	role: StorylineRole,
	required: StorylineRole,
): boolean {
	return ROLE_RANK[role] >= ROLE_RANK[required];
}

export function canEditStoryline(role: StorylineRole): boolean {
	return storylineRoleSatisfies(role, "editor");
}

export type StorylineRow = {
	id: string;
	user_id: string;
	name: string;
	layout: StorylineLayout;
	selected_avatars: Record<string, string>;
	selected_objects: Record<string, string>;
	forked_from_storyline_id: string | null;
	created_at: string;
	updated_at: string;
};

export type StorylineMembership = {
	role: StorylineRole;
	ownerId: string;
	storylineId: string;
	storyline: StorylineRow;
};

export function mapStorylineRow(row: Record<string, unknown>): StorylineRow {
	return {
		id: String(row.id),
		user_id: String(row.user_id),
		name: String(row.name ?? "Untitled storyline"),
		layout: parseStorylineLayout(row.layout),
		selected_avatars: parseSelectedMap(row.selected_avatars),
		selected_objects: parseSelectedMap(row.selected_objects),
		forked_from_storyline_id:
			typeof row.forked_from_storyline_id === "string"
				? row.forked_from_storyline_id
				: null,
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
	};
}

export async function getStorylineMembership(
	supabase: SupabaseClient,
	storylineId: string,
	userId: string,
): Promise<StorylineMembership | null> {
	if (!storylineId || !userId) return null;
	const { data } = await supabase
		.from("user_storylines")
		.select("*")
		.eq("id", storylineId)
		.maybeSingle();
	if (!data?.id) return null;
	const storyline = mapStorylineRow(data as Record<string, unknown>);
	if (storyline.user_id === userId) {
		return {
			role: "owner",
			ownerId: storyline.user_id,
			storylineId: storyline.id,
			storyline,
		};
	}
	const { data: share } = await supabase
		.from("storyline_shares")
		.select("role")
		.eq("storyline_id", storylineId)
		.eq("user_id", userId)
		.maybeSingle();
	if (!share) return null;
	const role = share.role === "editor" ? "editor" : "user";
	return {
		role,
		ownerId: storyline.user_id,
		storylineId: storyline.id,
		storyline,
	};
}

export async function assertStorylineAccess(
	supabase: SupabaseClient,
	storylineId: string,
	userId: string,
	required: StorylineRole = "user",
): Promise<StorylineMembership> {
	const membership = await getStorylineMembership(supabase, storylineId, userId);
	if (!membership) throw new StorylineAccessError("Storyline not found", 404);
	if (!storylineRoleSatisfies(membership.role, required)) {
		throw new StorylineAccessError(`Requires ${required} role on storyline`, 403);
	}
	return membership;
}

/**
 * May a finished job write a scene's take (avatar_generation_segments)? When the site put the job on the take itself,
 * or the job's account may edit it: its own scene, or one in a storyline it may edit.
 */
export function jobMayWriteTake(
	supabase: SupabaseClient,
	takeId: string,
	job: { id?: string | null; userId: string },
): Promise<boolean> {
	return askedAgain(() => mayWriteTake(supabase, takeId, job));
}

async function mayWriteTake(
	supabase: SupabaseClient,
	takeId: string,
	job: { id?: string | null; userId: string },
): Promise<boolean> {
	const { data: take } = await supabase
		.from("avatar_generation_segments")
		.select("generation_id, job_id")
		.eq("id", takeId)
		.maybeSingle();
	if (!take?.generation_id) return false;
	if (job.id && take.job_id === job.id) return true;
	const { data: scene } = await supabase
		.from("avatar_generations")
		.select("user_id, storyline_id")
		.eq("id", take.generation_id)
		.maybeSingle();
	if (!scene || !job.userId) return false;
	if (scene.user_id === job.userId) return true;
	const member = await getStorylineMembership(supabase, String(scene.storyline_id ?? ""), job.userId);
	return member != null && storylineRoleSatisfies(member.role, "editor");
}

export async function resolvePendingStorylineInvites(
	supabase: SupabaseClient,
	userId: string,
): Promise<void> {
	if (!userId) return;
	try {
		const { data: user } = await supabase
			.from("users")
			.select("email")
			.eq("id", userId)
			.maybeSingle();
		const email = (user?.email as string | null)?.trim().toLowerCase();
		if (!email || isPlaceholderAuthEmail(email)) return;
		const nowIso = new Date().toISOString();
		const { data: invites } = await supabase
			.from("storyline_invites")
			.select("id, storyline_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);
		for (const invite of invites ?? []) {
			if (
				invite.expires_at &&
				new Date(invite.expires_at as string).getTime() < Date.now()
			) {
				continue;
			}
			const role = invite.role === "editor" ? "editor" : "user";
			const { error } = await supabase.from("storyline_shares").upsert(
				{
					storyline_id: invite.storyline_id,
					user_id: userId,
					role,
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "storyline_id,user_id", ignoreDuplicates: true },
			);
			if (error) {
				console.warn("[storyline-access] share upsert failed", invite.id, error.message);
				continue;
			}
			await supabase
				.from("storyline_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[storyline-access] resolvePendingStorylineInvites failed:", e);
	}
}

export type AccessibleStoryline = StorylineRow & {
	shared: boolean;
	role: StorylineRole;
};

export async function listAccessibleStorylines(
	supabase: SupabaseClient,
	userId: string,
): Promise<AccessibleStoryline[]> {
	if (!userId) return [];
	await resolvePendingStorylineInvites(supabase, userId);

	const { data: owned, error: ownedErr } = await supabase
		.from("user_storylines")
		.select("*")
		.eq("user_id", userId)
		.order("updated_at", { ascending: false });
	if (ownedErr) throw new StorylineAccessError(ownedErr.message, 500);

	const { data: shares, error: shareErr } = await supabase
		.from("storyline_shares")
		.select("role, storyline:storyline_id(*)")
		.eq("user_id", userId);
	if (shareErr) throw new StorylineAccessError(shareErr.message, 500);

	const out: AccessibleStoryline[] = [];
	const seen = new Set<string>();
	for (const row of owned ?? []) {
		const v = mapStorylineRow(row as Record<string, unknown>);
		seen.add(v.id);
		out.push({ ...v, shared: false, role: "owner" });
	}
	for (const row of shares ?? []) {
		const raw = Array.isArray(row.storyline) ? row.storyline[0] : row.storyline;
		if (!raw?.id) continue;
		const v = mapStorylineRow(raw as Record<string, unknown>);
		if (seen.has(v.id)) continue;
		seen.add(v.id);
		out.push({
			...v,
			shared: true,
			role: row.role === "editor" ? "editor" : "user",
		});
	}
	return out.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
}

export type StorylineInviteRow = {
	id: string;
	storyline_id: string;
	role: "user" | "editor";
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
};

export async function listStorylineInvites(
	supabase: SupabaseClient,
	storylineId: string,
): Promise<StorylineInviteRow[]> {
	if (!storylineId) return [];
	const { data, error } = await supabase
		.from("storyline_invites")
		.select(
			"id, storyline_id, role, token, email, created_by, expires_at, created_at",
		)
		.eq("storyline_id", storylineId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });
	if (error) throw new StorylineAccessError(error.message, 500);
	const now = Date.now();
	return (data ?? [])
		.filter(
			(r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now,
		)
		.map((r) => ({
			id: r.id as string,
			storyline_id: r.storyline_id as string,
			role: r.role === "editor" ? "editor" : "user",
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}

export function publicStoryline(s: AccessibleStoryline) {
	return {
		id: s.id,
		name: s.name,
		layout: s.layout,
		selectedAvatars: s.selected_avatars,
		selectedObjects: s.selected_objects,
		forkedFromStorylineId: s.forked_from_storyline_id,
		shared: s.shared,
		role: s.role,
		createdAt: s.created_at,
		updatedAt: s.updated_at,
	};
}
