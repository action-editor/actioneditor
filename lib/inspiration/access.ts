/**
 * Share-aware access for inspiration_libraries.
 * Mirrors lib/pipeline/access.ts: owner > editor > viewer.
 */

import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import type { getServiceSupabase } from "@/lib/supabase/service";

type Supa = ReturnType<typeof getServiceSupabase>;

export type InspirationRole = "owner" | "editor" | "viewer";

const ROLE_RANK: Record<InspirationRole, number> = {
	viewer: 1,
	editor: 2,
	owner: 3,
};

export class InspirationAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "InspirationAccessError";
		this.status = status;
	}
}

export type InspirationLibraryRow = {
	id: string;
	user_id: string;
	name: string;
	created_at: string;
	updated_at: string;
};

export type InspirationMembership = {
	role: InspirationRole;
	ownerId: string;
	libraryId: string;
	library: InspirationLibraryRow;
};

function normalizeRole(raw: unknown): InspirationRole | null {
	if (raw === "owner" || raw === "editor" || raw === "viewer") return raw;
	return null;
}

export function mapLibraryRow(row: Record<string, unknown>): InspirationLibraryRow {
	return {
		id: String(row.id),
		user_id: String(row.user_id),
		name: String(row.name ?? "Untitled library"),
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
	};
}

export function inspirationRoleSatisfies(
	actor: InspirationRole,
	required: InspirationRole,
): boolean {
	return ROLE_RANK[actor] >= ROLE_RANK[required];
}

export function canEditInspirationLibrary(role: InspirationRole): boolean {
	return inspirationRoleSatisfies(role, "editor");
}

export function canShareInspirationLibrary(role: InspirationRole): boolean {
	return role === "owner";
}

export async function getInspirationMembership(
	supabase: Supa,
	libraryId: string,
	userId: string,
): Promise<InspirationMembership | null> {
	if (!libraryId || !userId) return null;
	const { data } = await supabase
		.from("inspiration_libraries")
		.select("*")
		.eq("id", libraryId)
		.maybeSingle();
	if (!data?.id) return null;
	const library = mapLibraryRow(data as Record<string, unknown>);
	if (library.user_id === userId) {
		return { role: "owner", ownerId: library.user_id, libraryId: library.id, library };
	}
	const { data: share } = await supabase
		.from("inspiration_library_shares")
		.select("role")
		.eq("library_id", libraryId)
		.eq("user_id", userId)
		.maybeSingle();
	const role = normalizeRole(share?.role);
	if (!role || role === "owner") return null;
	return { role, ownerId: library.user_id, libraryId: library.id, library };
}

export async function assertInspirationAccess(
	supabase: Supa,
	libraryId: string,
	userId: string,
	required: InspirationRole = "viewer",
): Promise<InspirationMembership> {
	const membership = await getInspirationMembership(supabase, libraryId, userId);
	if (!membership) throw new InspirationAccessError("Library not found", 404);
	if (!inspirationRoleSatisfies(membership.role, required)) {
		throw new InspirationAccessError(`Requires ${required} role on library`, 403);
	}
	return membership;
}

export async function listAccessibleLibraries(
	supabase: Supa,
	userId: string,
): Promise<Array<InspirationLibraryRow & { shared: boolean; role: InspirationRole }>> {
	const { data: owned } = await supabase
		.from("inspiration_libraries")
		.select("*")
		.eq("user_id", userId)
		.order("updated_at", { ascending: false });
	const { data: shares } = await supabase
		.from("inspiration_library_shares")
		.select("library_id, role")
		.eq("user_id", userId);
	const shareIds = (shares ?? []).map((s) => s.library_id as string);
	let sharedRows: Record<string, unknown>[] = [];
	if (shareIds.length) {
		const { data } = await supabase
			.from("inspiration_libraries")
			.select("*")
			.in("id", shareIds);
		sharedRows = (data ?? []) as Record<string, unknown>[];
	}
	const roleById = new Map(
		(shares ?? []).map((s) => [s.library_id as string, normalizeRole(s.role) ?? "viewer"]),
	);
	const out: Array<InspirationLibraryRow & { shared: boolean; role: InspirationRole }> = [];
	for (const row of owned ?? []) {
		const lib = mapLibraryRow(row as Record<string, unknown>);
		out.push({ ...lib, shared: false, role: "owner" });
	}
	for (const row of sharedRows) {
		const lib = mapLibraryRow(row);
		if (out.some((o) => o.id === lib.id)) continue;
		out.push({ ...lib, shared: true, role: roleById.get(lib.id) ?? "viewer" });
	}
	return out;
}

export async function resolvePendingInspirationInvites(
	supabase: Supa,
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
			.from("inspiration_library_invites")
			.select("id, library_id, role, created_by, expires_at")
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
			const role = invite.role === "editor" ? "editor" : "viewer";
			const { error } = await supabase.from("inspiration_library_shares").upsert(
				{
					library_id: invite.library_id,
					user_id: userId,
					role,
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "library_id,user_id", ignoreDuplicates: true },
			);
			if (error) continue;
			await supabase
				.from("inspiration_library_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[inspiration-access] resolvePendingInspirationInvites failed:", e);
	}
}
