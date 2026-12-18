import type { SupabaseClient } from "@supabase/supabase-js";
import { type AvatarMediaRef, parseMediaRefs, parseStringList } from "../avatar/types";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";

export type ObjectRole = "owner" | "user";

export interface ObjectRow {
	id: string;
	user_id: string;
	name: string;
	photos: AvatarMediaRef[];
	videos: AvatarMediaRef[];
	model_url: string | null;
	generation_prompts: string[];
	platform_name: string | null;
	platform_url: string | null;
	price: number | null;
	sales_description: string | null;
	created_at: string;
	updated_at: string;
}

export interface ObjectMembership {
	role: ObjectRole;
	ownerId: string;
	objectId: string;
	object: ObjectRow;
}

export class ObjectAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "ObjectAccessError";
		this.status = status;
	}
}

const ROLE_RANK: Record<ObjectRole, number> = { user: 1, owner: 2 };

export function objectRoleSatisfies(role: ObjectRole, required: ObjectRole): boolean {
	return ROLE_RANK[role] >= ROLE_RANK[required];
}

export function priceOrNull(raw: unknown): number | null {
	if (raw == null || raw === "") return null;
	const n = typeof raw === "number" ? raw : Number(raw);
	return Number.isFinite(n) ? n : null;
}

export function textOrNull(raw: unknown): string | null {
	if (raw == null) return null;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed ? trimmed : null;
}

export function mapObjectRow(row: Record<string, unknown>): ObjectRow {
	return {
		id: String(row.id),
		user_id: String(row.user_id),
		name: String(row.name ?? ""),
		photos: parseMediaRefs(row.photos),
		videos: parseMediaRefs(row.videos),
		model_url: (row.model_url as string | null) ?? null,
		generation_prompts: parseStringList(row.generation_prompts),
		platform_name: (row.platform_name as string | null) ?? null,
		platform_url: (row.platform_url as string | null) ?? null,
		price: priceOrNull(row.price),
		sales_description: (row.sales_description as string | null) ?? null,
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
	};
}

export async function getObjectMembership(
	supabase: SupabaseClient,
	objectId: string,
	userId: string,
): Promise<ObjectMembership | null> {
	if (!objectId || !userId) return null;
	const { data: obj } = await supabase
		.from("user_objects")
		.select("*")
		.eq("id", objectId)
		.maybeSingle();
	if (!obj?.id) return null;
	const mapped = mapObjectRow(obj as Record<string, unknown>);
	if (mapped.user_id === userId) {
		return { role: "owner", ownerId: mapped.user_id, objectId: mapped.id, object: mapped };
	}
	const { data: share } = await supabase
		.from("object_shares")
		.select("role")
		.eq("object_id", objectId)
		.eq("user_id", userId)
		.maybeSingle();
	if (!share) return null;
	return { role: "user", ownerId: mapped.user_id, objectId: mapped.id, object: mapped };
}

export async function assertObjectAccess(
	supabase: SupabaseClient,
	objectId: string,
	userId: string,
	required: ObjectRole = "user",
): Promise<ObjectMembership> {
	const membership = await getObjectMembership(supabase, objectId, userId);
	if (!membership) throw new ObjectAccessError("Object not found", 404);
	if (!objectRoleSatisfies(membership.role, required)) {
		throw new ObjectAccessError(`Requires ${required} role on object`, 403);
	}
	return membership;
}

export interface AccessibleObject extends ObjectRow {
	shared: boolean;
	role: ObjectRole;
}

export async function resolvePendingObjectInvites(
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
			.from("object_invites")
			.select("id, object_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);
		for (const invite of invites ?? []) {
			if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
				continue;
			}
			const { error } = await supabase.from("object_shares").upsert(
				{
					object_id: invite.object_id,
					user_id: userId,
					role: "user",
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "object_id,user_id", ignoreDuplicates: true },
			);
			if (error) {
				console.warn("[object-access] share upsert failed", invite.id, error.message);
				continue;
			}
			await supabase
				.from("object_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[object-access] resolvePendingObjectInvites failed:", e);
	}
}

export async function listAccessibleObjects(
	supabase: SupabaseClient,
	userId: string,
): Promise<AccessibleObject[]> {
	if (!userId) return [];
	await resolvePendingObjectInvites(supabase, userId);

	const { data: owned, error: ownedErr } = await supabase
		.from("user_objects")
		.select("*")
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (ownedErr) throw new ObjectAccessError(ownedErr.message, 500);

	const { data: shares, error: shareErr } = await supabase
		.from("object_shares")
		.select("role, object:object_id(*)")
		.eq("user_id", userId);
	if (shareErr) throw new ObjectAccessError(shareErr.message, 500);

	const out: AccessibleObject[] = [];
	const seen = new Set<string>();
	for (const row of owned ?? []) {
		const v = mapObjectRow(row as Record<string, unknown>);
		seen.add(v.id);
		out.push({ ...v, shared: false, role: "owner" });
	}
	for (const row of shares ?? []) {
		const raw = Array.isArray(row.object) ? row.object[0] : row.object;
		if (!raw?.id) continue;
		const v = mapObjectRow(raw as Record<string, unknown>);
		if (seen.has(v.id)) continue;
		seen.add(v.id);
		out.push({ ...v, shared: true, role: "user" });
	}
	return out;
}

export interface ObjectInviteRow {
	id: string;
	object_id: string;
	role: "user";
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
}

export async function listObjectInvites(
	supabase: SupabaseClient,
	objectId: string,
): Promise<ObjectInviteRow[]> {
	if (!objectId) return [];
	const { data, error } = await supabase
		.from("object_invites")
		.select("id, object_id, role, token, email, created_by, expires_at, created_at")
		.eq("object_id", objectId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });
	if (error) throw new ObjectAccessError(error.message, 500);
	const now = Date.now();
	return (data ?? [])
		.filter((r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now)
		.map((r) => ({
			id: r.id as string,
			object_id: r.object_id as string,
			role: "user" as const,
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}

export function publicObject(o: AccessibleObject) {
	return {
		id: o.id,
		name: o.name,
		photos: o.photos,
		videos: o.videos,
		modelUrl: o.model_url,
		generationPrompts: o.generation_prompts,
		platformName: o.platform_name,
		platformUrl: o.platform_url,
		price: o.price,
		salesDescription: o.sales_description,
		shared: o.shared,
		role: o.role,
		createdAt: o.created_at,
		updatedAt: o.updated_at,
	};
}
