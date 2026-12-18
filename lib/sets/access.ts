import type { SupabaseClient } from "@supabase/supabase-js";
import { firstBakedRoomId, parseSetGraph } from "./parse";
import type { SetGraph, SetPlacement, SetRoom } from "./types";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";

export type SetRole = "owner" | "user";

export interface SetRow {
	id: string;
	user_id: string;
	name: string;
	cover_url: string | null;
	rooms: SetRoom[];
	placements: SetPlacement[];
	walker_avatar_id: string | null;
	start_room_id: string | null;
	tour_enabled: boolean;
	generating_room_ids: string[];
	created_at: string;
	updated_at: string;
}

export interface SetMembership {
	role: SetRole;
	ownerId: string;
	setId: string;
	set: SetRow;
}

export class SetAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "SetAccessError";
		this.status = status;
	}
}

const ROLE_RANK: Record<SetRole, number> = { user: 1, owner: 2 };

export function setRoleSatisfies(role: SetRole, required: SetRole): boolean {
	return ROLE_RANK[role] >= ROLE_RANK[required];
}

function parseIdList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((x): x is string => typeof x === "string" && !!x.trim());
}

export function mapSetRow(row: Record<string, unknown>): SetRow {
	const graph = parseSetGraph(row.rooms, row.placements);
	return {
		id: String(row.id),
		user_id: String(row.user_id),
		name: String(row.name ?? ""),
		cover_url: (row.cover_url as string | null) ?? null,
		rooms: graph.rooms,
		placements: graph.placements,
		walker_avatar_id: (row.walker_avatar_id as string | null) ?? null,
		start_room_id: (row.start_room_id as string | null) ?? firstBakedRoomId(graph.rooms),
		tour_enabled: row.tour_enabled === true,
		generating_room_ids: parseIdList(row.generating_room_ids),
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
	};
}

export function setGraphOf(row: SetRow): SetGraph {
	return { rooms: row.rooms, placements: row.placements };
}

export async function getSetMembership(
	supabase: SupabaseClient,
	setId: string,
	userId: string,
): Promise<SetMembership | null> {
	if (!setId || !userId) return null;
	const { data: row } = await supabase.from("user_sets").select("*").eq("id", setId).maybeSingle();
	if (!row?.id) return null;
	const mapped = mapSetRow(row as Record<string, unknown>);
	if (mapped.user_id === userId) {
		return { role: "owner", ownerId: mapped.user_id, setId: mapped.id, set: mapped };
	}
	const { data: share } = await supabase
		.from("set_shares")
		.select("role")
		.eq("set_id", setId)
		.eq("user_id", userId)
		.maybeSingle();
	if (!share) return null;
	return { role: "user", ownerId: mapped.user_id, setId: mapped.id, set: mapped };
}

export async function assertSetAccess(
	supabase: SupabaseClient,
	setId: string,
	userId: string,
	required: SetRole = "user",
): Promise<SetMembership> {
	const membership = await getSetMembership(supabase, setId, userId);
	if (!membership) throw new SetAccessError("Set not found", 404);
	if (!setRoleSatisfies(membership.role, required)) {
		throw new SetAccessError(`Requires ${required} role on set`, 403);
	}
	return membership;
}

export async function loadPublicTourSet(
	supabase: SupabaseClient,
	setId: string,
): Promise<SetRow | null> {
	if (!setId) return null;
	const { data } = await supabase.from("user_sets").select("*").eq("id", setId).maybeSingle();
	if (!data?.id) return null;
	const mapped = mapSetRow(data as Record<string, unknown>);
	if (!mapped.tour_enabled) return null;
	return mapped;
}

export interface AccessibleSet extends SetRow {
	shared: boolean;
	role: SetRole;
}

export async function resolvePendingSetInvites(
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
			.from("set_invites")
			.select("id, set_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);
		for (const invite of invites ?? []) {
			if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
				continue;
			}
			const { error } = await supabase.from("set_shares").upsert(
				{
					set_id: invite.set_id,
					user_id: userId,
					role: "user",
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "set_id,user_id", ignoreDuplicates: true },
			);
			if (error) {
				console.warn("[set-access] share upsert failed", invite.id, error.message);
				continue;
			}
			await supabase
				.from("set_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[set-access] resolvePendingSetInvites failed:", e);
	}
}

export async function listAccessibleSets(
	supabase: SupabaseClient,
	userId: string,
): Promise<AccessibleSet[]> {
	if (!userId) return [];
	await resolvePendingSetInvites(supabase, userId);

	const { data: owned, error: ownedErr } = await supabase
		.from("user_sets")
		.select("*")
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (ownedErr) throw new SetAccessError(ownedErr.message, 500);

	const { data: shares, error: shareErr } = await supabase
		.from("set_shares")
		.select("role, set:set_id(*)")
		.eq("user_id", userId);
	if (shareErr) throw new SetAccessError(shareErr.message, 500);

	const out: AccessibleSet[] = [];
	const seen = new Set<string>();
	for (const row of owned ?? []) {
		const v = mapSetRow(row as Record<string, unknown>);
		seen.add(v.id);
		out.push({ ...v, shared: false, role: "owner" });
	}
	for (const row of shares ?? []) {
		const raw = Array.isArray(row.set) ? row.set[0] : row.set;
		if (!raw?.id) continue;
		const v = mapSetRow(raw as Record<string, unknown>);
		if (seen.has(v.id)) continue;
		seen.add(v.id);
		out.push({ ...v, shared: true, role: "user" });
	}
	return out;
}

export interface SetInviteRow {
	id: string;
	set_id: string;
	role: "user";
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
}

export async function listSetInvites(
	supabase: SupabaseClient,
	setId: string,
): Promise<SetInviteRow[]> {
	if (!setId) return [];
	const { data, error } = await supabase
		.from("set_invites")
		.select("id, set_id, role, token, email, created_by, expires_at, created_at")
		.eq("set_id", setId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });
	if (error) throw new SetAccessError(error.message, 500);
	const now = Date.now();
	return (data ?? [])
		.filter((r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now)
		.map((r) => ({
			id: r.id as string,
			set_id: r.set_id as string,
			role: "user" as const,
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}

export function publicSet(s: AccessibleSet) {
	return {
		id: s.id,
		name: s.name,
		coverUrl: s.cover_url,
		rooms: s.rooms,
		placements: s.placements,
		walkerAvatarId: s.walker_avatar_id,
		startRoomId: s.start_room_id,
		tourEnabled: s.tour_enabled,
		generatingRoomIds: s.generating_room_ids,
		shared: s.shared,
		role: s.role,
		createdAt: s.created_at,
		updatedAt: s.updated_at,
	};
}

export async function persistSetGraph(
	supabase: SupabaseClient,
	setId: string,
	graph: SetGraph,
	extra: Record<string, unknown> = {},
): Promise<SetRow> {
	// Parsed again on the way in, whoever built the graph (a route's raw
	// photo list, a tool, a worker result): only URLs a set may keep are saved.
	const clean = parseSetGraph(graph.rooms, graph.placements);
	const { data, error } = await supabase
		.from("user_sets")
		.update({
			rooms: clean.rooms,
			placements: clean.placements,
			updated_at: new Date().toISOString(),
			...extra,
		})
		.eq("id", setId)
		.select("*")
		.single();
	if (error || !data) throw new SetAccessError(error?.message ?? "Failed to save set", 500);
	return mapSetRow(data as Record<string, unknown>);
}
