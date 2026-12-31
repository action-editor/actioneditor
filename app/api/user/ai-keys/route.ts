import type { AppRequest } from "@/src/web/http";
import { ownKeyFailure, readOwnKeysState, removeOwnKey, saveOwnKey, setOwnKeyUses } from "@/lib/llm/own-keys";
import { readSaveAs } from "@/lib/keys/named";
import { ownKeyRouteUser } from "@/lib/llm/own-keys/session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The account's own AI keys (Settings → Keys), lib/llm/own-keys.
 *
 * GET                     → OwnKeysState (never a key: its last four characters only)
 * PUT    { provider, key, connection? | name?, use? } → { state }   the key is checked with the provider before it is kept;
 *                            connection replaces that key, name adds one beside the others (lib/keys/named.ts), neither replaces the one in use
 * DELETE { provider, connection? } → { state }   the one in use when none is named; with the last one, uses that pointed at it are unset
 * PATCH  { uses }          → { state }   uses left out are unchanged, null unsets one
 *
 * Errors are { error, code } with a status. 503 when this site cannot keep keys (no
 * CREDENTIALS_KEY); GET still answers then, with `configured: false`, so the page can say so.
 * Every plan may use this. The session cookie only (lib/llm/own-keys/session.ts).
 */

// Saving a key asks the provider for its models first.
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

function failed(err: unknown, step: string): Response {
	const failure = ownKeyFailure(err);
	// Only the step and a database line are logged. Nothing thrown in lib/llm/own-keys carries a key.
	if (failure.status === 500) console.error(`[ai-keys] ${step} failed:`, err instanceof Error ? err.message : "unknown error");
	return Response.json({ error: failure.error, code: failure.code }, { status: failure.status, headers: NO_STORE });
}

async function body(request: AppRequest): Promise<Record<string, unknown>> {
	const parsed = (await request.json().catch(() => null)) as unknown;
	return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export async function GET(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	try {
		return Response.json(await readOwnKeysState(getServiceSupabase(), who.userId), { headers: NO_STORE });
	} catch (err) {
		return failed(err, "read");
	}
}

export async function PUT(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const sent = await body(request);
	const { provider, key } = sent;
	try {
		const state = await saveOwnKey(getServiceSupabase(), who.userId, provider, key, request.signal, readSaveAs(sent));
		return Response.json({ state }, { headers: NO_STORE });
	} catch (err) {
		return failed(err, "save");
	}
}

export async function DELETE(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const { provider, connection } = await body(request);
	try {
		const state = await removeOwnKey(getServiceSupabase(), who.userId, provider, typeof connection === "string" ? connection : null);
		return Response.json({ state }, { headers: NO_STORE });
	} catch (err) {
		return failed(err, "remove");
	}
}

export async function PATCH(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const { uses } = await body(request);
	try {
		const state = await setOwnKeyUses(getServiceSupabase(), who.userId, uses);
		return Response.json({ state }, { headers: NO_STORE });
	} catch (err) {
		return failed(err, "uses");
	}
}
