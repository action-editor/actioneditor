import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { deleteFollowingForUser, updateFollowingForUser } from "@/lib/following/mutations";
import { accountDraftFromHandleOrUrl, type PlatformRow } from "@/lib/following/pulse";
import { followingWithJoins } from "@/lib/queries/following";
import type { FollowingAccountInsert } from "@/lib/types/following";

async function userId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

async function listPlatforms() {
	const supabase = getServiceSupabase();
	const { data } = await supabase.from("platforms").select("id, name, slug").order("name", { ascending: true });
	return (data ?? []) as PlatformRow[];
}

export async function PATCH(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const body = (await request.json().catch(() => ({}))) as {
		name?: string;
		handleOrUrl?: string;
		removeAccountId?: string;
		accounts?: FollowingAccountInsert[];
	};
	const supabase = getServiceSupabase();
	const { data: row } = await supabase
		.from("following")
		.select("*")
		.eq("id", id)
		.eq("user_id", uid)
		.eq("deleted", false)
		.maybeSingle();
	if (!row) return Response.json({ error: "Following not found" }, { status: 404 });
	const current = await followingWithJoins(supabase, row);

	let accounts: FollowingAccountInsert[] | undefined = body.accounts;
	if (body.handleOrUrl?.trim() || body.removeAccountId) {
		const platforms = await listPlatforms();
		const next: FollowingAccountInsert[] = current.accounts
			.filter((a) => a.id !== body.removeAccountId)
			.map((a) => ({
				platform_id: a.platform_id,
				handle: a.handle,
				url: a.url,
			}));
		if (body.handleOrUrl?.trim()) {
			const draft = accountDraftFromHandleOrUrl(body.handleOrUrl, platforms);
			if (!draft.ok) return Response.json({ error: draft.reason }, { status: 400 });
			const dup = next.some(
				(a) =>
					a.platform_id === draft.account.platform_id &&
					(a.handle ?? "").toLowerCase() === draft.handle.toLowerCase(),
			);
			if (!dup) next.push(draft.account);
		}
		accounts = next;
	}

	const updated = await updateFollowingForUser(supabase, uid, id, {
		name: body.name,
		accounts,
	});
	if (!updated.ok) return Response.json({ error: updated.error }, { status: updated.status });

	const { data: fresh } = await supabase.from("following").select("*").eq("id", id).single();
	if (!fresh) return Response.json({ error: "Failed to load following" }, { status: 500 });
	const following = await followingWithJoins(supabase, fresh);
	return Response.json({ following });
}

export async function DELETE(_request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const supabase = getServiceSupabase();
	const removed = await deleteFollowingForUser(supabase, uid, id);
	if (!removed.ok) return Response.json({ error: removed.error }, { status: removed.status });
	return new Response(null, { status: 204 });
}
