import type { AppRequest } from "@/src/web/http";
import { AvatarAccessError, assertAvatarAccess } from "@/lib/avatar/access";
import { avatarCards, avatarPeople, setPersonLink } from "@/lib/cards/people";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export const maxDuration = 60;

function fail(e: unknown): Response {
	if (e instanceof AvatarAccessError) return Response.json({ error: e.message }, { status: e.status });
	return Response.json({ error: e instanceof Error ? e.message : "Something went wrong" }, { status: 500 });
}

/**
 * GET /api/avatars/:id/people
 *   The names and voices in the caller's footage that are linked to this
 *   avatar, and the ones that look like it.
 * GET /api/avatars/:id/people?cards=1&key=
 *   The cards filed under the avatar (or under one linked name or voice).
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ avatarId: string }> }) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	const q = request.nextUrl.searchParams;
	const supabase = getServiceSupabase();
	try {
		const membership = await assertAvatarAccess(supabase, avatarId, userId, "user");
		if (q.get("cards")) return Response.json(await avatarCards(supabase, userId, avatarId, { key: q.get("key") ?? undefined }));
		return Response.json(await avatarPeople(supabase, userId, { id: avatarId, name: membership.avatar.name }));
	} catch (e) {
		return fail(e);
	}
}

/**
 * POST /api/avatars/:id/people { key, label?, state: "linked" | "rejected" | "none" }
 * Link a name or voice to the avatar, say it is not them, or forget the
 * choice. A key of "card:<moment id>" with state "rejected" takes one card out.
 * The choice is the caller's own.
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ avatarId: string }> }) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const key = typeof body.key === "string" ? body.key.trim() : "";
	const state = body.state === "linked" || body.state === "rejected" ? body.state : body.state === "none" ? null : undefined;
	if (!key || state === undefined) return Response.json({ error: 'key and state ("linked", "rejected" or "none") are required' }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "user");
		await setPersonLink(supabase, userId, avatarId, key, typeof body.label === "string" ? body.label : "", state);
		return Response.json({ ok: true });
	} catch (e) {
		return fail(e);
	}
}
