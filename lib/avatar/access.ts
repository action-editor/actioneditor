import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import {
	type AvatarMediaRef,
	type AvatarPlatform,
	type AvatarSubjectKind,
	parseAvatarPlatforms,
	parseMediaRefs,
	parseStringList,
} from "./types";

export type AvatarRole = "owner" | "user";

export interface AvatarClipRow {
	id: string;
	avatar_id: string;
	kind: "source" | "output";
	url: string;
	name: string | null;
	file_id: string | null;
	source_id: string | null;
	provider: string | null;
	content_type: string | null;
	origin: string | null;
	used_clip_ids: string[];
	created_at: string;
	look?: Partial<AvatarMediaRef> | null;
	posts: Array<{
		id: string;
		social_connection_id: string;
		posted_at: string;
		source: string;
		pipeline_id: string | null;
	}>;
}

export interface AvatarRow {
	id: string;
	user_id: string;
	name: string;
	subject_kind: AvatarSubjectKind;
	source_images: AvatarMediaRef[];
	generation_prompts: string[];
	platforms: AvatarPlatform[];
	voice_id: string | null;
	voice_sample_urls: string[];
	model_url: string | null;
	talking_style: "auto" | "photo" | "stylized";
	interests: string | null;
	bio: string | null;
	created_at: string;
	updated_at: string;
}

/** Undefined means the caller omitted the field. Null clears it. Empty string clears it. */
export function optionalNullableText(raw: unknown): string | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed ? trimmed : null;
}

export interface AvatarMembership {
	role: AvatarRole;
	ownerId: string;
	avatarId: string;
	avatar: AvatarRow;
}

export class AvatarAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "AvatarAccessError";
		this.status = status;
	}
}

const ROLE_RANK: Record<AvatarRole, number> = { user: 1, owner: 2 };

export function avatarRoleSatisfies(role: AvatarRole, required: AvatarRole): boolean {
	return ROLE_RANK[role] >= ROLE_RANK[required];
}

export function mapAvatarRow(row: Record<string, unknown>): AvatarRow {
	const kind = row.subject_kind === "human" ? "human" : "ai";
	return {
		id: String(row.id),
		user_id: String(row.user_id),
		name: String(row.name ?? ""),
		subject_kind: kind,
		source_images: parseMediaRefs(row.source_images),
		generation_prompts: parseStringList(row.generation_prompts),
		platforms: parseAvatarPlatforms(row.platforms),
		voice_id: (row.voice_id as string | null) ?? null,
		voice_sample_urls: parseStringList(row.voice_sample_urls),
		model_url: (row.model_url as string | null) ?? null,
		talking_style:
			row.talking_style === "photo" || row.talking_style === "stylized"
				? row.talking_style
				: "auto",
		interests: optionalNullableText(row.interests) ?? null,
		bio: optionalNullableText(row.bio) ?? null,
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
	};
}

export function mapAvatarClipRow(row: Record<string, unknown>): AvatarClipRow {
	const postsRaw = row.posts ?? row.avatar_content_posts;
	const posts = Array.isArray(postsRaw)
		? postsRaw.map((p) => {
				const o = p as Record<string, unknown>;
				return {
					id: String(o.id),
					social_connection_id: String(o.social_connection_id),
					posted_at: String(o.posted_at ?? ""),
					source: String(o.source ?? "manual"),
					pipeline_id: (o.pipeline_id as string | null) ?? null,
				};
			})
		: [];
	return {
		id: String(row.id),
		avatar_id: String(row.avatar_id),
		kind: row.kind === "output" ? "output" : "source",
		url: String(row.url ?? ""),
		name: (row.name as string | null) ?? null,
		file_id: (row.file_id as string | null) ?? null,
		source_id: (row.source_id as string | null) ?? null,
		provider: (row.provider as string | null) ?? null,
		content_type: (row.content_type as string | null) ?? null,
		origin: (row.origin as string | null) ?? null,
		used_clip_ids: Array.isArray(row.used_clip_ids)
			? row.used_clip_ids.filter((id): id is string => typeof id === "string")
			: [],
		created_at: String(row.created_at ?? ""),
		look:
			row.look && typeof row.look === "object"
				? (row.look as Partial<AvatarMediaRef>)
				: null,
		posts,
	};
}

export async function getAvatarMembership(
	supabase: SupabaseClient,
	avatarId: string,
	userId: string,
): Promise<AvatarMembership | null> {
	if (!avatarId || !userId) return null;
	const { data: avatar } = await supabase
		.from("user_avatars")
		.select("*")
		.eq("id", avatarId)
		.maybeSingle();
	if (!avatar?.id) return null;
	const mapped = mapAvatarRow(avatar as Record<string, unknown>);
	if (mapped.user_id === userId) {
		return { role: "owner", ownerId: mapped.user_id, avatarId: mapped.id, avatar: mapped };
	}
	const { data: share } = await supabase
		.from("avatar_shares")
		.select("role")
		.eq("avatar_id", avatarId)
		.eq("user_id", userId)
		.maybeSingle();
	if (!share) return null;
	return { role: "user", ownerId: mapped.user_id, avatarId: mapped.id, avatar: mapped };
}

export async function assertAvatarAccess(
	supabase: SupabaseClient,
	avatarId: string,
	userId: string,
	required: AvatarRole = "user",
): Promise<AvatarMembership> {
	const membership = await getAvatarMembership(supabase, avatarId, userId);
	if (!membership) throw new AvatarAccessError("Avatar not found", 404);
	if (!avatarRoleSatisfies(membership.role, required)) {
		throw new AvatarAccessError(`Requires ${required} role on avatar`, 403);
	}
	return membership;
}

export interface AccessibleAvatar extends AvatarRow {
	shared: boolean;
	role: AvatarRole;
	clips: AvatarClipRow[];
}

export async function resolvePendingAvatarInvites(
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
			.from("avatar_invites")
			.select("id, avatar_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);
		for (const invite of invites ?? []) {
			if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
				continue;
			}
			const { error } = await supabase.from("avatar_shares").upsert(
				{
					avatar_id: invite.avatar_id,
					user_id: userId,
					role: "user",
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "avatar_id,user_id", ignoreDuplicates: true },
			);
			if (error) {
				console.warn("[avatar-access] share upsert failed", invite.id, error.message);
				continue;
			}
			await supabase
				.from("avatar_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[avatar-access] resolvePendingAvatarInvites failed:", e);
	}
}

async function loadClipsForAvatars(
	supabase: SupabaseClient,
	avatarIds: string[],
): Promise<Map<string, AvatarClipRow[]>> {
	const map = new Map<string, AvatarClipRow[]>();
	if (avatarIds.length === 0) return map;
	const { data, error } = await supabase
		.from("avatar_clips")
		.select("*, posts:avatar_content_posts(*)")
		.in("avatar_id", avatarIds)
		.order("created_at", { ascending: false });
	if (error) throw new AvatarAccessError(error.message, 500);
	for (const row of data ?? []) {
		const clip = mapAvatarClipRow(row as Record<string, unknown>);
		const list = map.get(clip.avatar_id) ?? [];
		list.push(clip);
		map.set(clip.avatar_id, list);
	}
	return map;
}

export async function listAccessibleAvatars(
	supabase: SupabaseClient,
	userId: string,
): Promise<AccessibleAvatar[]> {
	if (!userId) return [];
	await resolvePendingAvatarInvites(supabase, userId);

	const { data: owned, error: ownedErr } = await supabase
		.from("user_avatars")
		.select("*")
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (ownedErr) throw new AvatarAccessError(ownedErr.message, 500);

	const { data: shares, error: shareErr } = await supabase
		.from("avatar_shares")
		.select("role, avatar:avatar_id(*)")
		.eq("user_id", userId);
	if (shareErr) throw new AvatarAccessError(shareErr.message, 500);

	const out: AccessibleAvatar[] = [];
	const seen = new Set<string>();
	for (const row of owned ?? []) {
		const v = mapAvatarRow(row as Record<string, unknown>);
		seen.add(v.id);
		out.push({ ...v, shared: false, role: "owner", clips: [] });
	}
	for (const row of shares ?? []) {
		const raw = Array.isArray(row.avatar) ? row.avatar[0] : row.avatar;
		if (!raw?.id) continue;
		const v = mapAvatarRow(raw as Record<string, unknown>);
		if (seen.has(v.id)) continue;
		seen.add(v.id);
		out.push({ ...v, shared: true, role: "user", clips: [] });
	}

	const clipMap = await loadClipsForAvatars(
		supabase,
		out.map((a) => a.id),
	);
	for (const a of out) a.clips = clipMap.get(a.id) ?? [];
	return out;
}

export interface AvatarInviteRow {
	id: string;
	avatar_id: string;
	role: "user";
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
}

export async function listAvatarInvites(
	supabase: SupabaseClient,
	avatarId: string,
): Promise<AvatarInviteRow[]> {
	if (!avatarId) return [];
	const { data, error } = await supabase
		.from("avatar_invites")
		.select("id, avatar_id, role, token, email, created_by, expires_at, created_at")
		.eq("avatar_id", avatarId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });
	if (error) throw new AvatarAccessError(error.message, 500);
	const now = Date.now();
	return (data ?? [])
		.filter((r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now)
		.map((r) => ({
			id: r.id as string,
			avatar_id: r.avatar_id as string,
			role: "user" as const,
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}

export function publicAvatar(a: AccessibleAvatar) {
	return {
		id: a.id,
		name: a.name,
		subjectKind: a.subject_kind,
		sourceImages: a.source_images,
		generationPrompts: a.generation_prompts,
		platforms: a.platforms,
		voiceId: a.voice_id,
		voiceSampleUrls: a.voice_sample_urls,
		modelUrl: a.model_url,
		talkingStyle: a.talking_style,
		interests: a.interests,
		bio: a.bio,
		shared: a.shared,
		role: a.role,
		clips: a.clips.map((c) => ({
			id: c.id,
			kind: c.kind,
			url: c.url,
			name: c.name,
			origin: c.origin,
			usedClipIds: c.used_clip_ids,
			look: c.look ?? null,
			posts: c.posts.map((p) => ({
				id: p.id,
				socialConnectionId: p.social_connection_id,
				postedAt: p.posted_at,
				source: p.source,
			})),
			createdAt: c.created_at,
		})),
		createdAt: a.created_at,
		updatedAt: a.updated_at,
	};
}
