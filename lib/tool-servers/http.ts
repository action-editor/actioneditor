/**
 * The settings routes for a person's tool servers, as functions a test can call
 * (app/api/user/tool-servers/). Each takes the account from the signed session, which the route
 * reads, and answers `Cache-Control: no-store`. No answer carries a secret: a connection is its
 * `ToolServerInfo`.
 *
 * GET    → { servers, presets, max }
 * POST   { label, url, authKind, token? | headerName?, headerValue? } → { server, authorizeUrl? }
 * DELETE ?id=<uuid> → { ok: true }
 * POST   test { id } → { server, toolCount }
 * GET    oauth/callback?state=&code= → the sign-in finished, or why not
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { addToolServer, completeToolServerSignIn, listToolServers, removeToolServer, testToolServer, type ToolServerAnswer, type ToolServerDeps } from "./service";
import { MAX_TOOL_SERVERS, TOOL_SERVER_PRESETS } from "./shared";

const NO_STORE = { "Cache-Control": "no-store" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function refuse(status: number, error: string, code?: string): Response {
	return Response.json(code ? { error, code } : { error }, { status, headers: NO_STORE });
}

function answer<T>(result: ToolServerAnswer<T>): Response {
	if (!result.ok) return refuse(result.status, result.error, result.code);
	return Response.json(result.value, { headers: NO_STORE });
}

export async function handleListToolServers(supabase: SupabaseClient, userId: string | null): Promise<Response> {
	if (!userId) return refuse(401, "Unauthorized");
	try {
		const servers = await listToolServers(supabase, userId);
		return Response.json({ servers, presets: TOOL_SERVER_PRESETS, max: MAX_TOOL_SERVERS }, { headers: NO_STORE });
	} catch (e) {
		console.error("[tool-servers] read failed:", e instanceof Error ? e.message : "error");
		return refuse(500, "Could not read your tool servers");
	}
}

export async function handleAddToolServer(supabase: SupabaseClient, userId: string | null, request: Request, deps: ToolServerDeps = {}): Promise<Response> {
	if (!userId) return refuse(401, "Unauthorized");
	const body: unknown = await request.json().catch(() => null);
	try {
		return answer(await addToolServer(supabase, userId, body, deps));
	} catch (e) {
		// The name only: the request body holds the secret and is never logged.
		console.error("[tool-servers] add failed:", e instanceof Error ? e.name : "error");
		return refuse(500, "Could not add the tool server");
	}
}

export async function handleDeleteToolServer(supabase: SupabaseClient, userId: string | null, request: Request): Promise<Response> {
	if (!userId) return refuse(401, "Unauthorized");
	const id = new URL(request.url).searchParams.get("id") ?? "";
	if (!UUID.test(id)) return refuse(400, "Say which tool server to remove", "invalid_request");
	try {
		await removeToolServer(supabase, userId, id.toLowerCase());
		return Response.json({ ok: true }, { headers: NO_STORE });
	} catch (e) {
		console.error("[tool-servers] remove failed:", e instanceof Error ? e.message : "error");
		return refuse(500, "Could not remove the tool server");
	}
}

export async function handleTestToolServer(supabase: SupabaseClient, userId: string | null, request: Request, deps: ToolServerDeps = {}): Promise<Response> {
	if (!userId) return refuse(401, "Unauthorized");
	const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
	const id = typeof body?.id === "string" ? body.id : "";
	if (!UUID.test(id)) return refuse(400, "Say which tool server to check", "invalid_request");
	try {
		return answer(await testToolServer(supabase, userId, id.toLowerCase(), deps));
	} catch (e) {
		console.error("[tool-servers] check failed:", e instanceof Error ? e.name : "error");
		return refuse(500, "Could not check the tool server");
	}
}

/** What the callback page says. The code and the state are read from the address and never logged. */
export async function handleToolServerCallback(
	supabase: SupabaseClient,
	sessionUserId: string | null,
	request: Request,
	deps: ToolServerDeps = {},
): Promise<{ ok: true; label: string } | { ok: false; code: string }> {
	const params = new URL(request.url).searchParams;
	const state = (params.get("state") ?? "").slice(0, 200);
	const code = (params.get("code") ?? "").slice(0, 4000);
	const error = (params.get("error") ?? "").slice(0, 200);
	try {
		const result = await completeToolServerSignIn(supabase, { state, code: error ? "" : code, error, sessionUserId }, deps);
		if (!result.ok) return { ok: false, code: result.code };
		return { ok: true, label: result.value.server.label };
	} catch (e) {
		console.error("[tool-servers] sign-in callback failed:", e instanceof Error ? e.name : "error");
		return { ok: false, code: "failed" };
	}
}
