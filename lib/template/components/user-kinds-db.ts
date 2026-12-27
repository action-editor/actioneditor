/**
 * User graphic kinds in Postgres. One template_components row per kind:
 * kind_slug is the single builtin `user_graphic` kind (so the foreign key to
 * template_component_kinds holds), the kind itself lives in `kind_def`, the
 * owner in `owner_id`, and who else may insert it in `shared_with`
 * (`["team"]` is the people on the owner's team; a `project:<id>` entry from
 * before projects were removed grants nothing). The table is in supabase/schema.sql.
 * Server only.
 */

import type { SupabaseService } from "@/lib/mcp/types";
import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { getTeamMembership, listTeamMemberUserIds } from "@/lib/team/seats";
import type { MotionSpec } from "./motion";
import type { ComponentRatio } from "./types";
import { parseUserGraphicKind, type UserGraphicKind } from "./user-kinds";

/** The one template_component_kinds row every user graphic hangs off. */
export const USER_GRAPHIC_KIND_SLUG = "user_graphic";

export const TEAM_SHARE = "team";

export interface UserGraphicKindRow {
	id?: string;
	kind_slug: string;
	ratio: string;
	width: number;
	height: number;
	zones: Record<string, unknown>;
	edit: Record<string, unknown> | null;
	duration_seconds: number;
	thumbnail_url: string | null;
	is_builtin: boolean;
	user_id: string | null;
	owner_id: string | null;
	shared_with: string[];
	preview_url: string | null;
	default_motion: Partial<MotionSpec> | null;
	family: "graphic";
	kind_def: UserGraphicKind;
	updated_at?: string;
}

export interface StoredUserGraphicKind extends UserGraphicKind {
	rowId?: string;
	ownerId: string | null;
	sharedWith: string[];
	ratio: string;
}

function ratioOf(raw: unknown): ComponentRatio {
	return raw === "16:9" || raw === "4:5" || raw === "1:1" ? raw : "9:16";
}

export function toRow(
	kind: UserGraphicKind,
	userId: string,
	opts?: { ratio?: string; edit?: Record<string, unknown> | null; sharedWith?: string[] },
): UserGraphicKindRow {
	const ratio = ratioOf(opts?.ratio);
	const dims = dimensionsForRatio(ratio);
	return {
		kind_slug: USER_GRAPHIC_KIND_SLUG,
		ratio,
		width: dims.width,
		height: dims.height,
		zones: {},
		edit: opts?.edit ?? null,
		duration_seconds: kind.defaultSeconds,
		thumbnail_url: kind.preview && /^https?:\/\//.test(kind.preview) ? kind.preview : null,
		is_builtin: false,
		user_id: userId,
		owner_id: userId,
		shared_with: opts?.sharedWith ?? [],
		preview_url: kind.preview ?? null,
		default_motion: kind.defaultMotion,
		family: "graphic",
		kind_def: kind,
	};
}

export function fromRow(row: Partial<UserGraphicKindRow> & { id?: string }): StoredUserGraphicKind {
	const kind = parseUserGraphicKind(row.kind_def);
	const sharedWith = Array.isArray(row.shared_with)
		? (row.shared_with as unknown[]).filter((s): s is string => typeof s === "string")
		: [];
	return {
		...kind,
		...(row.default_motion && typeof row.default_motion === "object" ? { defaultMotion: row.default_motion } : {}),
		...(typeof row.duration_seconds === "number" ? { defaultSeconds: Number(row.duration_seconds) } : {}),
		...(typeof row.preview_url === "string" && row.preview_url ? { preview: row.preview_url } : {}),
		...(row.id ? { rowId: row.id } : {}),
		ownerId: row.owner_id ?? row.user_id ?? null,
		sharedWith,
		ratio: typeof row.ratio === "string" ? row.ratio : "9:16",
	};
}

/** Can this user insert the kind: its owner, or a teammate of the owner's when it is team-wide. */
export function canUseUserKind(
	row: Pick<StoredUserGraphicKind, "ownerId" | "sharedWith">,
	userId: string,
	teammates: readonly string[],
): boolean {
	if (row.ownerId === userId) return true;
	return row.sharedWith.includes(TEAM_SHARE) && !!row.ownerId && teammates.includes(row.ownerId);
}

/** The others on the user's team (lib/team/seats.ts): whose team-wide kinds they may insert, and who sees theirs. */
async function teammatesOf(supabase: SupabaseService, userId: string): Promise<string[]> {
	const membership = await getTeamMembership(supabase, userId);
	if (!membership) return [];
	return (await listTeamMemberUserIds(supabase, membership.team.id)).filter((id) => id !== userId);
}

/**
 * The user's own kinds plus the ones a teammate shared team-wide.
 * `owner: "me"` keeps only their own rows; `owner: "shared"` only other
 * people's. `slug` asks for one.
 */
export async function listUserGraphicKinds(
	supabase: SupabaseService,
	userId: string,
	opts?: { owner?: "me" | "shared" | "all"; slug?: string },
): Promise<StoredUserGraphicKind[]> {
	const owner = opts?.owner ?? "all";
	const teammates = owner === "me" ? [] : await teammatesOf(supabase, userId);
	const owners = owner === "shared" ? teammates : [userId, ...teammates];
	if (owners.length === 0) return [];
	let query = supabase
		.from("template_components")
		.select("*")
		.eq("family", "graphic")
		.eq("is_builtin", false)
		.in("owner_id", owners);
	if (opts?.slug) query = query.eq("kind_def->>slug", opts.slug);
	const { data, error } = await query;
	if (error) throw new Error(error.message);
	const out: StoredUserGraphicKind[] = [];
	for (const raw of (data ?? []) as Array<Partial<UserGraphicKindRow> & { id?: string }>) {
		let kind: StoredUserGraphicKind;
		try {
			kind = fromRow(raw);
		} catch {
			continue;
		}
		const mine = kind.ownerId === userId;
		if (owner === "me" && !mine) continue;
		if (owner === "shared" && mine) continue;
		if (!canUseUserKind(kind, userId, teammates)) continue;
		out.push(kind);
	}
	return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** One saved kind the user may insert, with what it is made of; their own before a teammate's of the same slug. */
export async function getUserGraphicKind(
	supabase: SupabaseService,
	userId: string,
	slug: string,
): Promise<StoredUserGraphicKind | null> {
	const kinds = await listUserGraphicKinds(supabase, userId, { slug });
	return kinds.find((kind) => kind.ownerId === userId) ?? kinds[0] ?? null;
}

/** Insert or replace the caller's kind (matched on owner + slug). */
export async function putUserGraphicKind(
	supabase: SupabaseService,
	userId: string,
	kind: UserGraphicKind,
	opts?: { ratio?: string; edit?: Record<string, unknown> | null },
): Promise<StoredUserGraphicKind> {
	const { data: existing, error: findErr } = await supabase
		.from("template_components")
		.select("id, shared_with")
		.eq("owner_id", userId)
		.eq("family", "graphic")
		.eq("kind_def->>slug", kind.slug)
		.maybeSingle();
	if (findErr) throw new Error(findErr.message);
	const row = toRow(kind, userId, {
		...opts,
		sharedWith: Array.isArray(existing?.shared_with) ? (existing.shared_with as string[]) : [],
	});
	const payload = { ...row, updated_at: new Date().toISOString() };
	const { data, error } = existing
		? await supabase.from("template_components").update(payload).eq("id", existing.id).select("*").single()
		: await supabase.from("template_components").insert(payload).select("*").single();
	if (error || !data) throw new Error(error?.message ?? "Failed to save graphic");
	return fromRow(data as UserGraphicKindRow & { id: string });
}

/**
 * Replace who else may insert the kind: the whole team, or nobody. Only the
 * owner may. `teammates` is how many others see it now.
 */
export async function shareUserGraphicKind(
	supabase: SupabaseService,
	userId: string,
	slug: string,
	share: { teamWide?: boolean },
): Promise<{ ok: true; slug: string; sharedWith: string[]; teammates: number }> {
	const { data: existing, error: findErr } = await supabase
		.from("template_components")
		.select("id")
		.eq("owner_id", userId)
		.eq("family", "graphic")
		.eq("kind_def->>slug", slug)
		.maybeSingle();
	if (findErr) throw new Error(findErr.message);
	if (!existing) throw new Error("Not your graphic, or it does not exist");
	const sharedWith = share.teamWide ? [TEAM_SHARE] : [];
	const { error } = await supabase
		.from("template_components")
		.update({ shared_with: sharedWith, updated_at: new Date().toISOString() })
		.eq("id", existing.id);
	if (error) throw new Error(error.message);
	return { ok: true, slug, sharedWith, teammates: share.teamWide ? (await teammatesOf(supabase, userId)).length : 0 };
}

/** Delete the caller's kind. */
export async function deleteUserGraphicKind(
	supabase: SupabaseService,
	userId: string,
	slug: string,
): Promise<{ ok: true; removed: number }> {
	const { data, error } = await supabase
		.from("template_components")
		.delete()
		.eq("owner_id", userId)
		.eq("family", "graphic")
		.eq("kind_def->>slug", slug)
		.select("id");
	if (error) throw new Error(error.message);
	return { ok: true, removed: (data ?? []).length };
}
