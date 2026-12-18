import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { createFollowingForUser } from "@/lib/following/mutations";
import { accountDraftFromHandleOrUrl, type PlatformRow } from "@/lib/following/pulse";
import { followingWithJoins, listFollowingWithJoins } from "@/lib/queries/following";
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

export async function GET() {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	try {
		const [following, platforms] = await Promise.all([
			listFollowingWithJoins(supabase, uid),
			listPlatforms(),
		]);
		return Response.json({ following, platforms });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Failed" }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => ({}))) as {
		name?: string;
		handleOrUrl?: string;
		accounts?: FollowingAccountInsert[];
	};
	const supabase = getServiceSupabase();
	const platforms = await listPlatforms();
	const accounts: FollowingAccountInsert[] = [...(body.accounts ?? [])];
	let name = body.name?.trim() ?? "";
	if (body.handleOrUrl?.trim()) {
		const draft = accountDraftFromHandleOrUrl(body.handleOrUrl, platforms);
		if (!draft.ok) return Response.json({ error: draft.reason }, { status: 400 });
		accounts.push(draft.account);
		if (!name) name = draft.name;
	}
	if (!name) return Response.json({ error: "name or handleOrUrl is required" }, { status: 400 });
	const created = await createFollowingForUser(supabase, uid, { name, accounts });
	if (!created.ok) return Response.json({ error: created.error }, { status: created.status });
	const { data: row, error } = await supabase.from("following").select("*").eq("id", created.id).single();
	if (error || !row) {
		return Response.json({ error: error?.message ?? "Failed to load following" }, { status: 500 });
	}
	const following = await followingWithJoins(supabase, row);
	return Response.json({ following });
}
