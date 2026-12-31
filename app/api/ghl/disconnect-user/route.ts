import type { AppRequest } from "@/src/web/http";
import { unlinkLostKeys } from "@/integrations/highlevel-workflows";
import {
	SESSION_COOKIE,
	clearSessionCookieHeader,
	readSessionCookie,
} from "@/lib/ghl/sso";
import { disconnectAccount } from "@/lib/ghl/disconnect-account";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/ghl/disconnect-user
 * Body: { userId: string, locationId?: string, companyId?: string }
 *
 * Takes an account off a HighLevel location, or with only a company off all of that agency's locations
 * (lib/ghl/disconnect-account.ts says what goes, and what the workflows then run as). Workflows there stop using the
 * account's own keys. Somebody of that very location, somebody of the agency, or the account itself may ask. A
 * location the caller may not use is answered as one that is not there.
 *
 * If the caller is disconnecting themselves (the current viewer), we also
 * clear the `ae_session` cookie so the UI falls back to the picker.
 */
export async function POST(request: AppRequest) {
	const body = (await request.json().catch(() => null)) as {
		userId?: string;
		locationId?: string;
		companyId?: string;
	} | null;
	if (!body?.userId) {
		return Response.json({ error: "userId required" }, { status: 400 });
	}
	const { userId: targetUserId, locationId, companyId } = body;

	if (!companyId && !locationId) {
		return Response.json(
			{ error: "locationId or companyId required" },
			{ status: 400 },
		);
	}

	// Identity comes from the signed `ae_session` cookie (set by the OAuth callback and set-active-user).
	const viewerId = readSessionCookie(
		request.cookies.get(SESSION_COOKIE)?.value,
	);
	if (!viewerId) {
		return Response.json(
			{ error: "Not authenticated" },
			{ status: 401 },
		);
	}

	const isSelf = targetUserId === viewerId;
	try {
		const there = await disconnectAccount(getServiceSupabase(), { userId: targetUserId, by: viewerId, companyId: companyId ?? null, locationId: locationId ?? null });
		// Who took themselves off is not there any more when an earlier try got only that far: the rest is done now.
		if (!there && !isSelf) {
			return Response.json({ error: "Unknown GHL context" }, { status: 404 });
		}
		await unlinkLostKeys({ userId: targetUserId, agency: !locationId });
	} catch (err) {
		console.error("[ghl-disconnect-user] Failed:", err);
		return Response.json(
			{ error: "Failed to disconnect" },
			{ status: 500 },
		);
	}

	console.log(
		`[ghl-disconnect-user] Removed userId=${targetUserId} from ${locationId ? `location=${locationId}` : `company=${companyId}`} (viewer=${viewerId})`,
	);

	const headers: HeadersInit = { "Content-Type": "application/json" };
	if (isSelf) {
		(headers as Record<string, string>)["Set-Cookie"] =
			clearSessionCookieHeader();
	}

	return new Response(JSON.stringify({ ok: true, isSelf }), {
		status: 200,
		headers,
	});
}
