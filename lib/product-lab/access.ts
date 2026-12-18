import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";

/**
 * Share-aware access for product_lab_offers. Mirrors pipeline-access:
 * owner is product_lab_offers.user_id; collaborators are product_lab_offer_shares.
 */

export type OfferRole = "owner" | "editor" | "viewer";

const ROLE_RANK: Record<OfferRole, number> = {
	viewer: 1,
	editor: 2,
	owner: 3,
};

export interface OfferMembership {
	role: OfferRole;
	ownerId: string;
	offerId: string;
	collaboratorsMayGenerate: boolean;
}

export class OfferAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "OfferAccessError";
		this.status = status;
	}
}

function normalizeRole(raw: unknown): OfferRole | null {
	if (raw === "owner" || raw === "editor" || raw === "viewer") return raw;
	return null;
}

export function roleSatisfies(actor: OfferRole, required: OfferRole): boolean {
	return ROLE_RANK[actor] >= ROLE_RANK[required];
}

export async function getOfferMembership(
	supabase: SupabaseClient,
	offerId: string,
	userId: string,
): Promise<OfferMembership | null> {
	if (!offerId || !userId) return null;
	const { data: offer } = await supabase
		.from("product_lab_offers")
		.select("id, user_id, collaborators_may_generate")
		.eq("id", offerId)
		.maybeSingle();
	if (!offer?.id) return null;
	const ownerId = offer.user_id as string;
	const base = {
		ownerId,
		offerId: offer.id as string,
		collaboratorsMayGenerate: offer.collaborators_may_generate !== false,
	};
	if (ownerId === userId) return { role: "owner", ...base };
	const { data: share } = await supabase
		.from("product_lab_offer_shares")
		.select("role")
		.eq("offer_id", offerId)
		.eq("user_id", userId)
		.maybeSingle();
	const role = normalizeRole(share?.role);
	if (!role) return null;
	return { role, ...base };
}

export async function assertOfferAccess(
	supabase: SupabaseClient,
	offerId: string,
	userId: string,
	required: OfferRole = "viewer",
): Promise<OfferMembership> {
	const membership = await getOfferMembership(supabase, offerId, userId);
	if (!membership) throw new OfferAccessError("Offer not found", 404);
	if (ROLE_RANK[membership.role] < ROLE_RANK[required]) {
		throw new OfferAccessError(`Requires ${required} role on offer`, 403);
	}
	return membership;
}

export interface SharedOfferEntry {
	id: string;
	owner_id: string;
	role: OfferRole;
}

export async function listSharedOffers(
	supabase: SupabaseClient,
	userId: string,
): Promise<SharedOfferEntry[]> {
	if (!userId) return [];
	const { data, error } = await supabase
		.from("product_lab_offer_shares")
		.select("role, offer:offer_id(id, user_id)")
		.eq("user_id", userId);
	if (error) throw new OfferAccessError(error.message, 500);
	const out: SharedOfferEntry[] = [];
	for (const row of data ?? []) {
		const o = Array.isArray(row.offer) ? row.offer[0] : row.offer;
		if (!o?.id) continue;
		const role = normalizeRole(row.role);
		if (!role) continue;
		out.push({
			id: o.id as string,
			owner_id: o.user_id as string,
			role,
		});
	}
	return out;
}

export interface OfferInviteRow {
	id: string;
	offer_id: string;
	role: Exclude<OfferRole, "owner">;
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
}

export async function resolvePendingOfferInvites(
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
			.from("product_lab_offer_invites")
			.select("id, offer_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);
		for (const invite of invites ?? []) {
			if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
				continue;
			}
			const role = invite.role === "editor" ? "editor" : "viewer";
			await supabase.from("product_lab_offer_shares").upsert(
				{
					offer_id: invite.offer_id,
					user_id: userId,
					role,
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "offer_id,user_id", ignoreDuplicates: true },
			);
			await supabase
				.from("product_lab_offer_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[product-lab-access] resolvePendingOfferInvites failed:", e);
	}
}

export async function listOfferInvites(
	supabase: SupabaseClient,
	offerId: string,
): Promise<OfferInviteRow[]> {
	if (!offerId) return [];
	const { data, error } = await supabase
		.from("product_lab_offer_invites")
		.select("id, offer_id, role, token, email, created_by, expires_at, created_at")
		.eq("offer_id", offerId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });
	if (error) throw new OfferAccessError(error.message, 500);
	const now = Date.now();
	return (data ?? [])
		.filter((r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now)
		.map((r) => ({
			id: r.id as string,
			offer_id: r.offer_id as string,
			role: (r.role === "editor" ? "editor" : "viewer") as Exclude<OfferRole, "owner">,
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}

export type OfferShareRow = {
	id: string;
	userId: string;
	name: string;
	email: string | null;
	role: Exclude<OfferRole, "owner">;
};

/**
 * The offer's collaborators as the owner `callerId` sees them: an address
 * only where memberEmailShown allows it (an account id or a name must not
 * turn into an email).
 */
export async function listOfferShares(
	supabase: SupabaseClient,
	offerId: string,
	callerId: string,
): Promise<{ shares: OfferShareRow[]; invites: OfferInviteRow[] }> {
	const { data: shares, error } = await supabase
		.from("product_lab_offer_shares")
		.select(
			"id, user_id, role, created_at, user:users!product_lab_offer_shares_user_id_fkey(id, name, email)",
		)
		.eq("offer_id", offerId)
		.order("created_at", { ascending: true });
	if (error) throw new OfferAccessError(error.message, 500);
	const { memberEmailShown } = await import("@/lib/share/members");
	const emailOf = await memberEmailShown(supabase, callerId);
	const formatted: OfferShareRow[] = (shares ?? []).map((s) => {
		const raw = (s as { user?: { name?: string; email?: string } | Array<{ name?: string; email?: string }> }).user;
		const u = Array.isArray(raw) ? raw[0] : raw;
		const role = s.role === "editor" ? "editor" : "viewer";
		const email = emailOf(s.user_id as string, u?.email);
		return {
			id: s.id as string,
			userId: s.user_id as string,
			name: u?.name ?? email ?? "Unknown",
			email,
			role,
		};
	});
	return { shares: formatted, invites: await listOfferInvites(supabase, offerId) };
}

export function canGenerateOnOffer(membership: OfferMembership): boolean {
	if (membership.role === "owner") return true;
	if (membership.role === "viewer") return false;
	return membership.collaboratorsMayGenerate;
}
