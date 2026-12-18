import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { upsertTrendTopics } from "@/lib/inspiration/catalog";
import { parseChromePollBody } from "@/lib/inspiration/chrome-poll";

export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const body = await request.json().catch(() => ({}));
	const rows = parseChromePollBody(body);
	const supabase = getServiceSupabase();
	const upserted = await upsertTrendTopics(supabase, rows);
	return Response.json({ ok: true, upserted });
}
