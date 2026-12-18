import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { handleTestToolServer } from "@/lib/tool-servers/http";

/** POST { id } → check one of the person's tool servers by listing its tools. lib/tool-servers/http.ts. */

export const maxDuration = 60;

export async function POST(request: Request) {
	const cookieStore = await cookies();
	return handleTestToolServer(getServiceSupabase(), readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value), request);
}
