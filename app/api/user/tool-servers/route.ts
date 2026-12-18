import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { handleAddToolServer, handleDeleteToolServer, handleListToolServers } from "@/lib/tool-servers/http";

/**
 * A person's own tool servers (remote MCP servers), Settings → Keys → Tool servers.
 * The shapes are in lib/tool-servers/http.ts. The first-party session cookie only; a guest has
 * no account and gets 401. Adding one asks the server first, so it may take a few seconds.
 */

export const maxDuration = 60;

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET() {
	return handleListToolServers(getServiceSupabase(), await sessionUser());
}

export async function POST(request: Request) {
	return handleAddToolServer(getServiceSupabase(), await sessionUser(), request);
}

export async function DELETE(request: Request) {
	return handleDeleteToolServer(getServiceSupabase(), await sessionUser(), request);
}
