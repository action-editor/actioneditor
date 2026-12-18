import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { InspirationAccessError } from "@/lib/inspiration/access";
import {
	addAccountToLibrary,
	addFollowingPersonToLibrary,
	addVideoToLibrary,
	removeLibraryItem,
	setLibraryItemNote,
} from "@/lib/inspiration/libraries";

async function userId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const body = (await request.json().catch(() => ({}))) as {
		kind?: "video" | "account" | "following";
		url?: string;
		viralReferenceId?: string;
		handleOrUrl?: string;
		followingId?: string;
		notes?: string;
		displayName?: string;
		accounts?: Array<{ handle?: string | null; url?: string | null; platform?: string | null }>;
	};
	const supabase = getServiceSupabase();
	try {
		if (body.kind === "following") {
			if (!body.followingId) {
				return Response.json({ error: "followingId is required" }, { status: 400 });
			}
			const items = await addFollowingPersonToLibrary(supabase, {
				libraryId: id,
				userId: uid,
				followingId: body.followingId,
				displayName: body.displayName ?? body.notes ?? "",
				accounts: (body.accounts ?? []).map((a) => ({
					handle: a.handle ?? null,
					url: a.url ?? null,
					platform: a.platform ?? null,
				})),
			});
			return Response.json({ items, ingested: false });
		}
		if (body.kind === "account") {
			const item = await addAccountToLibrary(supabase, {
				libraryId: id,
				userId: uid,
				handleOrUrl: body.handleOrUrl ?? body.url ?? "",
				followingId: body.followingId ?? null,
				notes: body.notes ?? body.displayName ?? null,
			});
			return Response.json({ item, ingested: false });
		}
		const item = await addVideoToLibrary(supabase, {
			libraryId: id,
			userId: uid,
			url: body.url,
			viralReferenceId: body.viralReferenceId ?? null,
			notes: body.notes ?? null,
		});
		return Response.json({ item, ingested: false });
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 400 });
	}
}

/** Write a saved video's note: `{ itemId, notes }`. */
export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const body = (await request.json().catch(() => ({}))) as { itemId?: string; notes?: string };
	if (!body.itemId || typeof body.notes !== "string") {
		return Response.json({ error: "itemId and notes are required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await setLibraryItemNote(supabase, { libraryId: id, userId: uid, itemId: body.itemId, notes: body.notes });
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
	const itemId = request.nextUrl.searchParams.get("itemId");
	if (!itemId) return Response.json({ error: "itemId required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await removeLibraryItem(supabase, { libraryId: id, userId: uid, itemId });
		return Response.json({ ok: true });
	} catch (e) {
		if (e instanceof InspirationAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 400 });
	}
}
