import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import type { McpToolContext } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";

/** The signed-in person, for the playlist routes. Playlists are scoped by owner. */
export async function livestreamHttpContext(): Promise<McpToolContext | null> {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return null;
	return { userId, supabase: getServiceSupabase() };
}
