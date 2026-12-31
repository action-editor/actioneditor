import type { AppRequest } from "@/src/web/http";
import { connectProvider, deleteProviderConnection } from "@/lib/credentials/provider-credentials";
import { readSaveAs } from "@/lib/keys/named";
import { serviceKey } from "@/lib/keys/service-keys";
import { ownKeyRouteUser } from "@/lib/llm/own-keys/session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * A person's own key for a service such as Apify (lib/keys/service-keys.ts), kept on their account.
 * GET /api/keys lists it and /api/keys/shares shares it.
 *
 * PUT    { provider, key, connection? | name?, use? } → { ok }   the service is asked first; a refused key is not kept
 *                                      (which key it is saved as: lib/keys/named.ts)
 * DELETE ?provider=…&connection=… → { ok }   its shares end with it
 *
 * Never a key in an answer or a log. The person's own session cookie only.
 */

// Saving a key asks the service about it first.
export const maxDuration = 60;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function failed(e: unknown, step: string): Response {
	// The message only: the request holds the key and is never logged.
	console.error(`[service-keys] ${step} failed:`, e instanceof Error ? e.message : "error");
	return json({ error: "That did not work. Try again in a minute." }, 500);
}

export async function PUT(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const body = (await request.json().catch(() => null)) as { provider?: unknown; key?: unknown; connection?: unknown; name?: unknown; use?: unknown } | null;
	const service = typeof body?.provider === "string" ? serviceKey(body.provider) : null;
	if (!service) return json({ error: "That key cannot be kept here." }, 404);
	try {
		const result = await connectProvider(
			getServiceSupabase(),
			who.userId,
			{
				descriptor: { credentialFields: [{ key: "apiKey", label: "API key", secret: true }] },
				adapter: { id: service.id, verify: (secrets, fetchImpl) => service.check(secrets.apiKey, fetchImpl) },
			},
			{ apiKey: body?.key },
			undefined,
			readSaveAs(body),
		);
		return "error" in result.body ? json(result.body, result.status) : json({ ok: true });
	} catch (e) {
		return failed(e, "save");
	}
}

export async function DELETE(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const service = serviceKey(request.nextUrl.searchParams.get("provider") ?? "");
	if (!service) return json({ error: "Say which key to remove." }, 400);
	try {
		await deleteProviderConnection(getServiceSupabase(), who.userId, service.id, request.nextUrl.searchParams.get("connection"));
		return json({ ok: true });
	} catch (e) {
		return failed(e, "remove");
	}
}
