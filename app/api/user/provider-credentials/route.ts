import { readSaveAs } from "@/lib/keys/named";
import { cookies } from "@/src/web/request";
import { generatorProvider, listedProviders } from "@/lib/generators/registry";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { connectProvider, deleteProviderConnection, listProviderConnections, workingProviderConnection } from "@/lib/credentials/provider-credentials";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * A person's own keys for third-party AI accounts (Settings → Keys), lib/credentials/provider-credentials.ts.
 *
 * GET    → { providers: [{ id, label, summary, descriptor, connection | null }] }
 * PUT    { provider, secrets: { <field>: "…" } } → { connection }   (the vendor is asked first)
 * DELETE ?provider=<id> → { ok: true }
 *
 * The first-party session cookie only. No answer carries a key or its ciphertext: a connection
 * is its hint, what the vendor said about the account, and its state; a key shared with the
 * account that it uses is its owner's name (`sharedBy`) and its state. A guest has no account
 * and gets 401.
 */

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

const NO_STORE = { "Cache-Control": "no-store" };

function refuse(status: number, error: string, code?: string) {
	return Response.json(code ? { error, code } : { error }, { status, headers: NO_STORE });
}

export async function GET() {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	try {
		const supabase = getServiceSupabase();
		const connections = await listProviderConnections(supabase, userId);
		const providers = await Promise.all(
			listedProviders().map(async (p) => ({
				...p,
				connection: await workingProviderConnection(supabase, userId, p.id, connections.find((c) => c.provider === p.id) ?? null),
			})),
		);
		return Response.json({ providers }, { headers: NO_STORE });
	} catch (e) {
		console.error("[provider-credentials] read failed:", e instanceof Error ? e.message : e);
		return refuse(500, "Could not read the accounts connected to yours");
	}
}

export async function PUT(request: Request) {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	const body = (await request.json().catch(() => null)) as { provider?: unknown; secrets?: unknown; connection?: unknown; name?: unknown; use?: unknown } | null;
	const id = typeof body?.provider === "string" ? body.provider : "";
	const adapter = id ? generatorProvider(id) : null;
	const listed = listedProviders().find((p) => p.id === id);
	if (!adapter || !listed) return refuse(404, "That account cannot be connected here", "unknown_provider");
	try {
		const result = await connectProvider(getServiceSupabase(), userId, { descriptor: listed.descriptor, adapter }, body?.secrets, undefined, readSaveAs(body));
		return Response.json(result.body, { status: result.status, headers: NO_STORE });
	} catch (e) {
		// The message only: the request body holds the key and is never logged.
		console.error("[provider-credentials] save failed:", e instanceof Error ? e.message : "error");
		return refuse(500, "Could not keep the key on your account");
	}
}

export async function DELETE(request: Request) {
	const userId = await sessionUser();
	if (!userId) return refuse(401, "Unauthorized");
	const query = new URL(request.url).searchParams;
	const id = query.get("provider") ?? "";
	// Any listed id, whether or not the install still offers it: a key can always be taken off.
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) return refuse(400, "Say which account to disconnect", "invalid_request");
	try {
		await deleteProviderConnection(getServiceSupabase(), userId, id, query.get("connection"));
		return Response.json({ ok: true }, { headers: NO_STORE });
	} catch (e) {
		console.error("[provider-credentials] remove failed:", e instanceof Error ? e.message : e);
		return refuse(500, "Could not remove the key from your account");
	}
}
