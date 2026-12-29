import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { addEntry, removeEntry } from "@/lib/pages/entries";
import { passCookie } from "@/lib/pages/plan-passes";
import { PageInputError } from "@/lib/pages/types";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { getServiceSupabase } from "@/lib/supabase/service";
import { clientIp } from "@/lib/util/client-ip";

/**
 * Blocks visitors add below a page, only the types the site's owner allows (none by
 * default):
 * - promotion plans (`page` = the plan's name): like everything on a plan,
 *   anyone with its link may add or remove one (D1);
 * - member pages (`page` = the handle): signed-in visitors only, on pages
 *   whose member switched it on; the member, or whoever added it, removes one.
 *
 * POST { kind, page, block: { type, props }, author_name? } → { entry }
 *   (entry.pending: it waits for the site owner's approval before it shows)
 * DELETE { kind, page, id } → { ok }
 */

function pageKey(kind: unknown, page: unknown): string | null {
	if (kind === "member") return typeof page === "string" && /^[A-Za-z0-9-]{1,30}$/.test(page) ? page.toLowerCase() : null;
	if (kind !== "promotion") return null;
	const parsed = parsePlanId(page);
	return parsed.ok ? parsed.id : null;
}

export async function POST(request: AppRequest) {
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const key = pageKey(body?.kind, body?.page);
	if (!body || !key) return Response.json({ error: "Unknown page." }, { status: 400 });
	const who = clientIp(request.headers) ?? "unknown";
	if (guestCheckoutRateLimited(`page-entry:${who}`, Date.now(), 20)) {
		return Response.json({ error: "Too many blocks added. Wait a few minutes." }, { status: 429 });
	}
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	// On a member page the name is the account's own.
	let name = body.kind === "promotion" && typeof body.author_name === "string" ? body.author_name.trim().slice(0, 80) : "";
	if (!name && userId) {
		// The account's own name only: never part of its email address, which the page would show to everyone.
		const { data } = await getServiceSupabase().from("users").select("name").eq("id", userId).maybeSingle();
		name = ((data as { name?: string | null } | null)?.name ?? "").trim().slice(0, 80);
	}
	try {
		const entry = await addEntry(body.kind as string, key, body.block, { userId: userId ?? null, name: name || (body.kind === "promotion" ? "Guest" : ""), pass: request.cookies.get(passCookie(key))?.value });
		return Response.json({ entry });
	} catch (e) {
		if (e instanceof PageInputError) return Response.json({ error: e.message }, { status: 400 });
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest) {
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const key = pageKey(body?.kind, body?.page);
	if (!body || !key || typeof body.id !== "string") return Response.json({ error: "Unknown block." }, { status: 400 });
	try {
		const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
		return (await removeEntry(body.kind as string, key, body.id, userId ?? null, request.cookies.get(passCookie(key))?.value))
			? Response.json({ ok: true })
			: Response.json({ error: "Not found." }, { status: 404 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
}
