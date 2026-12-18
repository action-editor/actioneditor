import type { AppRequest } from "@/src/web/http";
import { generateInviteToken, memberEmailShown, resolveUserIdentifier } from "@/lib/share/members";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess, listOfferInvites } from "@/lib/product-lab/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	emailTargetOf,
	invalidShareIdResponse,
	revokeCollaborator,
	revokeFailureResponse,
	SHARE_SPECS,
	shareErrorResponse,
} from "@/lib/share/revoke";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "owner");
	} catch (e) {
		if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
	const { data: shares, error } = await supabase
		.from("product_lab_offer_shares")
		.select("id, user_id, role, created_at, user:users!product_lab_offer_shares_user_id_fkey(id, name, email)")
		.eq("offer_id", offerId)
		.order("created_at", { ascending: true });
	if (error) return shareErrorResponse(error, "offer");
	const emailOf = await memberEmailShown(supabase, userId);
	const formatted = (shares ?? []).map((s) => {
		const u = Array.isArray(s.user) ? s.user[0] : s.user;
		const email = emailOf(s.user_id as string, u?.email);
		return {
			id: s.id,
			userId: s.user_id,
			name: u?.name ?? email ?? "Unknown",
			email,
			role: s.role,
		};
	});
	const invites = (await listOfferInvites(supabase, offerId))
		.filter((i) => !!i.email)
		.map((i) => ({ id: i.id, email: i.email, role: i.role }));
	return Response.json({ shares: formatted, invites });
}

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "owner");
	} catch (e) {
		if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
	const body = (await request.json()) as { userIdentifier?: string; role?: string };
	const role = body.role === "editor" ? "editor" : "viewer";
	if (!body.userIdentifier) return Response.json({ error: "userIdentifier required" }, { status: 400 });
	const resolved = await resolveUserIdentifier(supabase, body.userIdentifier);
	if (!resolved.ok) {
		const trimmed = body.userIdentifier.trim();
		if (trimmed.includes("@") && !trimmed.startsWith("@") && resolved.status === 404) {
			const { data: invite, error } = await supabase
				.from("product_lab_offer_invites")
				.insert({
					offer_id: offerId,
					email: trimmed.toLowerCase(),
					role,
					token: generateInviteToken(),
					created_by: userId,
				})
				.select("id, email, role")
				.single();
			if (error) return shareErrorResponse(error, "offer");
			return Response.json({ ok: true, pending: true, invite });
		}
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share an offer with yourself" }, { status: 400 });
	}
	const { data: share, error } = await supabase
		.from("product_lab_offer_shares")
		.upsert(
			{ offer_id: offerId, user_id: resolved.userId, role, added_by: userId },
			{ onConflict: "offer_id,user_id" },
		)
		.select("id, user_id, role")
		.single();
	if (error) return shareErrorResponse(error, "offer");
	return Response.json({ ok: true, share });
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const shareId = request.nextUrl.searchParams.get("id");
	const inviteId = request.nextUrl.searchParams.get("inviteId");
	const supabase = getServiceSupabase();
	// Owner removes by email: the share and any pending invite to that address.
	const removeEmail = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);
	if (removeEmail) {
		try {
			await assertOfferAccess(supabase, offerId, userId, "owner");
		} catch (e) {
			if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
			throw e;
		}
		const out = await revokeCollaborator(supabase, SHARE_SPECS.productLabOffer, offerId, removeEmail);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "offer") ?? invalidShareIdResponse(shareId, "offer");
	if (badId) return badId;
	if (inviteId) {
		try {
			await assertOfferAccess(supabase, offerId, userId, "owner");
		} catch (e) {
			if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
			throw e;
		}
		const { data: revoked, error } = await supabase
			.from("product_lab_offer_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", inviteId)
			.eq("offer_id", offerId)
			.select("id");
		if (error) return shareErrorResponse(error, "offer");
		if (!revoked?.length) return Response.json({ error: "No invite with that id on this offer." }, { status: 404 });
		return Response.json({ ok: true });
	}
	if (shareId) {
		const { data: share } = await supabase
			.from("product_lab_offer_shares")
			.select("id, user_id, offer_id")
			.eq("id", shareId)
			.maybeSingle();
		if (!share) return Response.json({ error: "Share not found" }, { status: 404 });
		const membership = await assertOfferAccess(supabase, offerId, userId, "viewer").catch(() => null);
		const isOwner = membership?.role === "owner";
		if (!isOwner && share.user_id !== userId) {
			return Response.json({ error: "Not authorized" }, { status: 403 });
		}
		const { error } = await supabase.from("product_lab_offer_shares").delete().eq("id", shareId);
		if (error) return shareErrorResponse(error, "offer");
		return Response.json({ ok: true });
	}
	const { error } = await supabase
		.from("product_lab_offer_shares")
		.delete()
		.eq("offer_id", offerId)
		.eq("user_id", userId);
	if (error) return shareErrorResponse(error, "offer");
	return Response.json({ ok: true });
}
