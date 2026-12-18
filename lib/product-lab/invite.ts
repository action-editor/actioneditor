import type { SupabaseClient } from "@supabase/supabase-js";
import { shareDbError } from "@/lib/share/revoke";

export type AcceptOfferInviteResult = {
	ok: true;
	offerId: string;
	role: "owner" | "editor" | "viewer";
};

export class OfferInviteError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "OfferInviteError";
		this.status = status;
	}
}

export async function acceptOfferInvite(
	supabase: SupabaseClient,
	token: string,
	userId: string,
): Promise<AcceptOfferInviteResult> {
	const { data: invite } = await supabase
		.from("product_lab_offer_invites")
		.select("id, offer_id, role, expires_at, used_at, revoked_at, created_by")
		.eq("token", token)
		.maybeSingle();
	if (!invite) throw new OfferInviteError("Invite not found", 404);
	if (invite.revoked_at) throw new OfferInviteError("Invite has been revoked", 410);
	if (invite.used_at) throw new OfferInviteError("Invite has already been used", 410);
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		throw new OfferInviteError("Invite has expired", 410);
	}
	const { data: offer } = await supabase
		.from("product_lab_offers")
		.select("id, user_id")
		.eq("id", invite.offer_id)
		.maybeSingle();
	if (!offer) throw new OfferInviteError("Offer not found", 404);
	if (offer.user_id === userId) {
		await supabase
			.from("product_lab_offer_invites")
			.update({ used_at: new Date().toISOString(), used_by: userId })
			.eq("id", invite.id);
		return {
			ok: true,
			offerId: offer.id as string,
			role: "owner",
		};
	}
	const role = invite.role === "editor" ? "editor" : "viewer";
	const { data: existing } = await supabase
		.from("product_lab_offer_shares")
		.select("role")
		.eq("offer_id", offer.id)
		.eq("user_id", userId)
		.maybeSingle();
	if (!existing) {
		const { error } = await supabase.from("product_lab_offer_shares").insert({
			offer_id: offer.id,
			user_id: userId,
			role,
			added_by: invite.created_by ?? userId,
		});
		if (error) {
			const mapped = shareDbError(error, { entity: "offer" });
			throw new OfferInviteError(mapped.error, mapped.status);
		}
	}
	await supabase
		.from("product_lab_offer_invites")
		.update({ used_at: new Date().toISOString(), used_by: userId })
		.eq("id", invite.id);
	return {
		ok: true,
		offerId: offer.id as string,
		role: (existing?.role as "editor" | "viewer" | undefined) ?? role,
	};
}

export async function revokeOfferInvite(
	supabase: SupabaseClient,
	offerId: string,
	inviteId: string,
): Promise<void> {
	const { data, error } = await supabase
		.from("product_lab_offer_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", inviteId)
		.eq("offer_id", offerId)
		.is("used_at", null)
		.select("id");
	if (error) {
		const mapped = shareDbError(error, { entity: "offer", by: "id" });
		throw new OfferInviteError(mapped.error, mapped.status);
	}
	if (!data?.length) throw new OfferInviteError("No open invite with that id on this offer.", 404);
}
