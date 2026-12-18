import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { listAccessibleLibraries, resolvePendingInspirationInvites } from "@/lib/inspiration/access";
import { createLibrary } from "@/lib/inspiration/libraries";

async function userId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET() {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	await resolvePendingInspirationInvites(supabase, uid);
	const libraries = await listAccessibleLibraries(supabase, uid);
	return Response.json({ libraries });
}

export async function POST(request: AppRequest) {
	const uid = await userId();
	if (!uid) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => ({}))) as { name?: string };
	const supabase = getServiceSupabase();
	const library = await createLibrary(supabase, { userId: uid, name: body.name });
	return Response.json({ library });
}
