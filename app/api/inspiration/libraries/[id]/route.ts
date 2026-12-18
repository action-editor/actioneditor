import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	InspirationAccessError,
	assertInspirationAccess,
} from "@/lib/inspiration/access";
import { deleteLibrary, listLibraryItems, renameLibrary, setLibraryPurpose } from "@/lib/inspiration/libraries";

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
		const membership = await assertInspirationAccess(supabase, id, uid, "viewer");
		const items = await listLibraryItems(supabase, id);
		return Response.json({ library: membership.library, role: membership.role, items });
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const body = (await request.json().catch(() => ({}))) as { name?: string; purpose?: string };
	const supabase = getServiceSupabase();
	try {
		// The name is the owner's; what the list is for, anyone who can edit it.
		if (typeof body.name === "string") {
			await renameLibrary(supabase, { libraryId: id, userId: uid, name: body.name });
		}
		if (typeof body.purpose === "string") {
			await setLibraryPurpose(supabase, { libraryId: id, userId: uid, purpose: body.purpose });
		}
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 400 });
	}
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const supabase = getServiceSupabase();
	try {
		await deleteLibrary(supabase, { libraryId: id, userId: uid });
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 400 });
	}
}
