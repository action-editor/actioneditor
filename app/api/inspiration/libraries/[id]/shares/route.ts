import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { InspirationAccessError, assertInspirationAccess } from "@/lib/inspiration/access";
import { mintLibraryInvite, shareLibrary } from "@/lib/inspiration/libraries";
import { memberEmailShown, resolveUserIdentifier } from "@/lib/share/members";
import {
	emailTargetOf,
	invalidShareIdResponse,
	revokeCollaborator,
	revokeFailureResponse,
	SHARE_SPECS,
	shareErrorResponse,
} from "@/lib/share/revoke";

async function userId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertInspirationAccess(supabase, id, uid, "owner");
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
	const { data: shares } = await supabase
		.from("inspiration_library_shares")
		.select("id, user_id, role, created_at, user:users!inspiration_library_shares_user_id_fkey(id, name, email)")
		.eq("library_id", id);
	const { data: invites } = await supabase
		.from("inspiration_library_invites")
		.select("id, email, role, token, created_at")
		.eq("library_id", id)
		.is("used_at", null)
		.is("revoked_at", null);
	const emailOf = await memberEmailShown(supabase, uid);
	return Response.json({
		shares: (shares ?? []).map((s) => {
			const u = Array.isArray(s.user) ? s.user[0] : s.user;
			const email = emailOf(s.user_id as string, u?.email);
			return {
				id: s.id,
				userId: s.user_id,
				role: s.role,
				name: u?.name ?? email ?? "Unknown",
				email,
			};
		}),
		invites: (invites ?? []).map((inv) => ({
			...inv,
			path: `/inspiration-invite/${inv.token}`,
		})),
	});
}

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const body = (await request.json().catch(() => ({}))) as {
		identifier?: string;
		email?: string;
		role?: "viewer" | "editor";
		link?: boolean;
	};
	const role = body.role === "editor" ? "editor" : "viewer";
	const supabase = getServiceSupabase();
	try {
		if (body.link) {
			const invite = await mintLibraryInvite(supabase, {
				libraryId: id,
				ownerId: uid,
				role,
			});
			return Response.json({ invite });
		}
		if (body.email && !body.identifier) {
			const invite = await mintLibraryInvite(supabase, {
				libraryId: id,
				ownerId: uid,
				role,
				email: body.email,
			});
			return Response.json({ invite });
		}
		const resolved = body.identifier
			? await resolveUserIdentifier(supabase, body.identifier)
			: null;
		if (!resolved || !resolved.ok) {
			return Response.json({ error: "User not found" }, { status: 404 });
		}
		await shareLibrary(supabase, {
			libraryId: id,
			ownerId: uid,
			targetUserId: resolved.userId,
			role,
		});
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 400 });
	}
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const shareId = request.nextUrl.searchParams.get("shareId");
	const inviteId = request.nextUrl.searchParams.get("inviteId");
	const supabase = getServiceSupabase();
	try {
		await assertInspirationAccess(supabase, id, uid, "owner");
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
	// Remove by email (or a user id): the share and any pending invite to that address.
	const removeEmail = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);
	if (removeEmail) {
		const out = await revokeCollaborator(supabase, SHARE_SPECS.inspirationLibrary, id, removeEmail);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "library") ?? invalidShareIdResponse(shareId, "library");
	if (badId) return badId;
	if (shareId) {
		const { error } = await supabase
			.from("inspiration_library_shares")
			.delete()
			.eq("id", shareId)
			.eq("library_id", id);
		if (error) return shareErrorResponse(error, "library");
	}
	if (inviteId) {
		const { error } = await supabase
			.from("inspiration_library_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", inviteId)
			.eq("library_id", id);
		if (error) return shareErrorResponse(error, "library");
	}
	return Response.json({ ok: true });
}
