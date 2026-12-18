/**
 * The person's fRedirect connections (Settings, and the editor's Links tab):
 * GET → { connection }: every connected fRedirect, the default first.
 * POST { origin, token } → add (or replace) the fRedirect at that address.
 * PATCH { fredirect } → make that fRedirect the default.
 * DELETE ?fredirect=<address> → disconnect that one (this site's fRedirect when none is named).
 */
import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { connectOwnFredirect, disconnectFredirect, fredirectConnection, setDefaultFredirect } from "../connection";
import { errorResponse, fredirectParam, NO_STORE, sessionUserId } from "./shared";

export async function GET(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	try {
		return Response.json({ connection: await fredirectConnection(getServiceSupabase(), auth.userId) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

export async function DELETE(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	try {
		const supabase = getServiceSupabase();
		await disconnectFredirect(supabase, auth.userId, fredirectParam(request));
		return Response.json({ connection: await fredirectConnection(supabase, auth.userId) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

export async function POST(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	try {
		const supabase = getServiceSupabase();
		const result = await connectOwnFredirect(supabase, { userId: auth.userId, origin: body?.origin, token: body?.token });
		if (!result.ok) return Response.json({ error: result.error }, { status: result.status, headers: NO_STORE });
		return Response.json({ connection: await fredirectConnection(supabase, auth.userId) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

export async function PATCH(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	try {
		const supabase = getServiceSupabase();
		if (!(await setDefaultFredirect(supabase, auth.userId, body?.fredirect))) {
			return Response.json({ error: "That fRedirect is not connected." }, { status: 404, headers: NO_STORE });
		}
		return Response.json({ connection: await fredirectConnection(supabase, auth.userId) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}
