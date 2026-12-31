import type { AppRequest } from "@/src/web/http";
import { addKeyShare, listKeyShares, removeKeyShare, setShareExtra, type ShareAnswer, chooseSharedKey } from "@/lib/keys/shares";
import { ownKeyRouteUser } from "@/lib/llm/own-keys/session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Sharing a key kept on this site with other people (lib/keys/shares.ts), as
 * /api/social-connections/shares does for social accounts.
 *
 * GET    ?provider=…&connection=…         → { shares }   the caller's own key: who it is shared with, and how much each used it
 * POST   { provider, connection?, userIdentifier } → { ok, shares }   the owner adds a person (email, account id or name)
 * PATCH  { id, use: boolean, acceptSpace? } → { ok }   the person it is shared with runs their work on it, or stops;
 *                                            409 when it comes with a Space and they have not accepted that
 *        { id, bucket | space: boolean }  → { ok, shares }   the owner adds their Hugging Face bucket or Space to a share, or takes it out
 * DELETE ?id=…                            → { ok }   the owner removes a person, or the person leaves
 *
 * `connection`: which of the owner's keys at that provider (lib/keys/named.ts); left out, their first.
 *
 * Never a key in an answer. The person's own session cookie only (lib/llm/own-keys/session.ts).
 */

const NO_STORE = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const refused = (r: Extract<ShareAnswer<unknown>, { ok: false }>) => json({ error: r.error }, r.status);
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export async function GET(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const list = await listKeyShares(getServiceSupabase(), who.userId, text(request.nextUrl.searchParams.get("provider")), text(request.nextUrl.searchParams.get("connection")));
	return list.ok ? json({ shares: list.value }) : refused(list);
}

export async function POST(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const body = (await request.json().catch(() => null)) as { provider?: unknown; connection?: unknown; userIdentifier?: unknown } | null;
	const provider = text(body?.provider);
	const connection = text(body?.connection);
	const person = text(body?.userIdentifier);
	if (!provider || !person) return json({ error: "Say which key, and who to share it with." }, 400);
	const db = getServiceSupabase();
	const added = await addKeyShare(db, who.userId, provider, person, connection);
	if (!added.ok) return refused(added);
	const list = await listKeyShares(db, who.userId, provider, connection);
	return json({ ok: true, shares: list.ok ? list.value : [] });
}

export async function PATCH(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const body = (await request.json().catch(() => null)) as { id?: unknown; use?: unknown; bucket?: unknown; space?: unknown; acceptSpace?: unknown } | null;
	const db = getServiceSupabase();
	const extra = typeof body?.bucket === "boolean" ? "bucket" : typeof body?.space === "boolean" ? "space" : null;
	if (extra) {
		const set = await setShareExtra(db, who.userId, text(body?.id), extra, body?.[extra] === true);
		if (!set.ok) return refused(set);
		const list = await listKeyShares(db, who.userId, "huggingface", set.value);
		return json({ ok: true, shares: list.ok ? list.value : [] });
	}
	if (typeof body?.use !== "boolean") return json({ error: "Say whether to use the key." }, 400);
	const done = await chooseSharedKey(db, who.userId, text(body.id), body.use, body.acceptSpace === true);
	return done.ok ? json({ ok: true }) : refused(done);
}

export async function DELETE(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	const done = await removeKeyShare(getServiceSupabase(), who.userId, text(request.nextUrl.searchParams.get("id")));
	return done.ok ? json({ ok: true }) : refused(done);
}
