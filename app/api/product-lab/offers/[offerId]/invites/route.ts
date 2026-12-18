import type { AppRequest } from "@/src/web/http";
import { generateInviteToken } from "@/lib/share/members";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { OfferAccessError, assertOfferAccess, listOfferInvites } from "@/lib/product-lab/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import { shareErrorResponse } from "@/lib/share/revoke";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	let membership;
	try {
		membership = await assertOfferAccess(supabase, offerId, userId, "owner");
	} catch (e) {
		if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
	const invites = (await listOfferInvites(supabase, offerId)).filter((i) => !i.email);
	return Response.json({
		invites: invites.map((i) => ({
			id: i.id,
			role: i.role,
			token: i.token,
			path: `/app/product-lab-invite/${i.token}`,
		})),
	});
}

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const supabase = getServiceSupabase();
	let membership;
	try {
		membership = await assertOfferAccess(supabase, offerId, userId, "owner");
	} catch (e) {
		if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
	const body = (await request.json().catch(() => ({}))) as { role?: string; expiresInDays?: number };
	const role = body.role === "viewer" ? "viewer" : "editor";
	let expiresAt: string | null = null;
	if (typeof body.expiresInDays === "number" && body.expiresInDays > 0) {
		expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000).toISOString();
	}
	const token = generateInviteToken();
	const { data, error } = await supabase
		.from("product_lab_offer_invites")
		.insert({
			offer_id: offerId,
			role,
			token,
			created_by: userId,
			expires_at: expiresAt,
		})
		.select("id, token, role")
		.single();
	if (error || !data) return shareErrorResponse(error, "offer");
	return Response.json({
		invite: {
			id: data.id,
			role: data.role,
			token: data.token,
			path: `/app/product-lab-invite/${data.token}`,
		},
	});
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ offerId: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { offerId } = await params;
	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "id required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertOfferAccess(supabase, offerId, userId, "owner");
	} catch (e) {
		if (e instanceof OfferAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
	await supabase
		.from("product_lab_offer_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", id);
	return Response.json({ ok: true });
}
