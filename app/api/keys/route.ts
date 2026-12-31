import type { AppRequest } from "@/src/web/http";
import { listAllComputeConnections } from "@/lib/compute/store";
import { HIGHLEVEL_SSO_HEADER } from "@/lib/ghl/active-user";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { verifyGhlSsoFrom } from "@/lib/ghl/sso-attempts";
import { listProviderConnections } from "@/lib/credentials/provider-credentials";
import { keyTableOf, NamedKeyError, renameKey, chooseKey } from "@/lib/keys/named";
import { keysSharedWith, stopUsingSharedKey } from "@/lib/keys/shares";
import { readOwnKeysState } from "@/lib/llm/own-keys";
import { ownKeyRouteUser } from "@/lib/llm/own-keys/session";
import { getServiceSupabase } from "@/lib/supabase/service";
import { linkKeyToWorkflow, workflowKeysForPage } from "@/integrations/highlevel-workflows";

/**
 * Settings → Keys: every key kept on this site that the
 * signed-in person can see, read from the stores that keep them. Keys kept in this browser are
 * read by the page itself and never come here.
 *
 * GET  ?locationId=…&companyId=…  → { accountAi, accountCompute, accountService, sharedWithMe, highLevel }
 *      Every key the person keeps, in use or not (lib/keys/named.ts).
 *      accountService: keys for services such as Apify (./service, lib/keys/service-keys.ts), HeyGen and Higgsfield.
 *      sharedWithMe: keys other people shared with the person (./shares, lib/keys/shares.ts).
 *      highLevel is null outside a HighLevel location; inside one it is the workflow keys of the
 *      location and its agency, who may change them (from HighLevel's SSO payload, x-ghl-sso),
 *      and what the scope's own site reported when its workflows are forwarded there.
 * PATCH { provider, connection, use: true } → { ok }   the person's own work runs on this key from now on
 *       { provider, connection, name }      → { ok, name }   renames it; what points at it goes on
 * POST ?locationId=…  { share: { provider, connection?, to: "location" | "company" } } → the GET answer
 *      Runs the location's or the agency's HighLevel workflows on the person's own key on the
 *      account (K2): checked with the provider, then kept as a link to that key, never a copy.
 *      Only an admin of that location or agency may. The key never comes back.
 *
 * Never a key in an answer: last four characters only. The session cookie decides whose keys.
 */

// Sharing a Hugging Face token makes the scope's Space, as pasting it does.
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

async function view(request: AppRequest, userId: string) {
	const supabase = getServiceSupabase();
	const locationId = request.nextUrl.searchParams.get("locationId");
	const companyId = request.nextUrl.searchParams.get("companyId");
	const [accountAi, accountCompute, accountService, sharedWithMe] = await Promise.all([
		readOwnKeysState(supabase, userId).catch(() => null),
		listAllComputeConnections(supabase, userId).catch(() => []),
		listProviderConnections(supabase, userId, { all: true })
			.then((all) => all.filter((c) => keyTableOf(c.provider) !== null))
			.catch(() => []),
		keysSharedWith(supabase, userId).catch(() => []),
	]);
	let highLevel = null;
	if (locationId) {
		const auth = await getInternalUserForGhl(request, { locationId, companyId });
		if (auth.ok && auth.internalUserId === userId) {
			const sso = verifyGhlSsoFrom(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
			highLevel = await workflowKeysForPage(locationId, sso, supabase, {}, userId).catch(() => null);
		}
	}
	return { accountAi, accountCompute, accountService, sharedWithMe, highLevel };
}

export async function GET(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	return Response.json(await view(request, who.userId), { headers: NO_STORE });
}

export async function PATCH(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const body = (await request.json().catch(() => null)) as { provider?: unknown; connection?: unknown; use?: unknown; name?: unknown } | null;
	const { provider, connection } = body ?? {};
	if (typeof provider !== "string" || typeof connection !== "string" || (body?.use !== true && typeof body?.name !== "string")) {
		return Response.json({ error: "Say which key, and what to change." }, { status: 400, headers: NO_STORE });
	}
	const supabase = getServiceSupabase();
	try {
		if (body?.use === true) {
			await chooseKey(supabase, who.userId, provider, connection);
			await stopUsingSharedKey(supabase, who.userId, provider);
			return Response.json({ ok: true }, { headers: NO_STORE });
		}
		return Response.json({ ok: true, name: await renameKey(supabase, who.userId, provider, connection, body?.name) }, { headers: NO_STORE });
	} catch (e) {
		if (e instanceof NamedKeyError) return Response.json({ error: e.message }, { status: e.status, headers: NO_STORE });
		console.error("[keys] change failed:", e instanceof Error ? e.message : "error");
		return Response.json({ error: "That did not work. Try again in a minute." }, { status: 500, headers: NO_STORE });
	}
}

export async function POST(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const raw = (await request.json().catch(() => null)) as { share?: { provider?: unknown; connection?: unknown; to?: unknown } } | null;
	const share = raw?.share;
	const locationId = request.nextUrl.searchParams.get("locationId");
	const companyId = request.nextUrl.searchParams.get("companyId");
	if (!share || typeof share.provider !== "string" || (share.to !== "location" && share.to !== "company")) {
		return Response.json({ error: "Say which key and which workflows should run on it." }, { status: 400, headers: NO_STORE });
	}
	if (!locationId) return Response.json({ error: "Open this inside a HighLevel location to run its workflows on your key." }, { status: 400, headers: NO_STORE });
	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return auth.response;
	if (auth.internalUserId !== who.userId) return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
	const sso = verifyGhlSsoFrom(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
	const error = await linkKeyToWorkflow(locationId, sso, who.userId, share.provider, share.to, undefined, undefined, typeof share.connection === "string" ? share.connection : "");
	if (error) return Response.json({ error }, { status: 400, headers: NO_STORE });
	return Response.json(await view(request, who.userId), { headers: NO_STORE });
}
