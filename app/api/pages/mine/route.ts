import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { appChoices } from "@/lib/pages/app-blocks";
import {
	adoptGuestPage,
	checkGuestHandle,
	claimGuestHandle,
	deleteGuestPage,
	GUEST_KEYS_PER_BROWSER,
	GUEST_PAGE_COOKIE,
	GUEST_PAGE_COOKIE_PATH,
	type GuestKeys,
	guestKeyOpensPage,
	guestPagesAllowed,
	myGuestPage,
	readGuestKeys,
	saveGuestPage,
	withCurrent,
	writeGuestKeys,
} from "@/lib/pages/guest";
import { checkHandle, claimHandle, myPage, saveMyPage, setMemberVisitors } from "@/lib/pages/member";
import { type AppSource, PageInputError } from "@/lib/pages/types";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { clientIp } from "@/lib/util/client-ip";

const APP_SOURCES: readonly AppSource[] = ["library", "renders", "templates", "storylines"];

/**
 * Settings → My page: the signed-in
 * member's own page at /u/<handle>.
 *
 * GET — lib/pages/member.ts MyPage.
 * GET ?choices=library|renders|templates|storylines — { choices }: the member's
 *   own things an app block may show (lib/pages/app-blocks.ts appChoices).
 * POST { action, … }:
 *   check { handle } → { ok, handle, reason? } (is it free?)
 *   claim { handle } → { result: ok|same|taken|too_soon|hidden, handle }
 *   save { blocks, publish } → { blocks } (publish false keeps it a draft)
 *   visitors { on } → { visitorsOn } (signed-in visitors may add blocks below the page; signed in only)
 *
 * Guests (stage 6): where the site lets anyone make a member page, the same
 * calls work signed out, on the guest page whose key is in this browser's
 * `ae_guest_page` cookie (http-only, scoped to /api/pages). GET answers
 * lib/pages/guest.ts GuestMyPage; the first claim or save makes the page and
 * sets the cookie. POST open { key } is an edit link being opened: a key that
 * opens a page is put in the cookie. Signed in with a key in the cookie, GET
 * moves that page to the account first (`adopted`: moved, or has-page when
 * the account already has one) and drops the cookie once it moved or is gone.
 * Signed out where guests may not make pages, and with no page here: 401.
 *
 * The cookie keeps up to 5 guest pages' keys (lib/pages/guest.ts GuestKeys),
 * the one being edited first. Signed out: switch { slot } edits another of
 * them, new starts another page (the next claim or save makes it), delete
 * deletes the page being edited and its name.
 */
const NO_STORE = { "Cache-Control": "private, no-store" };

function cookieValue(request: AppRequest): string {
	return request.cookies.get(GUEST_PAGE_COOKIE)?.value ?? "";
}

function guestKeys(request: AppRequest): GuestKeys {
	return readGuestKeys(cookieValue(request));
}

function keysCookie(request: AppRequest, keys: GuestKeys): string {
	const value = writeGuestKeys(keys);
	const secure = request.nextUrl.protocol === "https:" ? "; Secure" : "";
	const base = `${GUEST_PAGE_COOKIE}=${value}; Path=${GUEST_PAGE_COOKIE_PATH}; HttpOnly; SameSite=Lax${secure}`;
	return value ? `${base}; Max-Age=${400 * 86_400}` : `${base}; Max-Age=0`;
}

/** The cookie to set for `keys`, or undefined when the browser already holds them. */
function cookieIfChanged(request: AppRequest, keys: GuestKeys): string | undefined {
	return writeGuestKeys(keys) === cookieValue(request) ? undefined : keysCookie(request, keys);
}

function json(body: unknown, init: { status?: number; cookie?: string } = {}): Response {
	const headers = new Headers(NO_STORE);
	if (init.cookie) headers.append("Set-Cookie", init.cookie);
	return Response.json(body, { status: init.status ?? 200, headers });
}

function errorResponse(e: unknown): Response {
	const message = e instanceof Error ? e.message : String(e);
	return json({ error: message }, { status: e instanceof PageInputError ? 400 : 500 });
}

export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	const keys = guestKeys(request);
	try {
		if (!session.ok) {
			// Signed out: a guest's page, or a blank one where guests may make one.
			const { page, keep } = await myGuestPage(keys);
			if (!page.hasPage && !page.canEdit && page.others.length === 0) return session.response;
			return json(page, { cookie: cookieIfChanged(request, keep) });
		}
		const choices = request.nextUrl.searchParams.get("choices");
		if (choices !== null) {
			if (!APP_SOURCES.includes(choices as AppSource)) return json({ error: "Unknown choices." }, { status: 400 });
			return json({ choices: await appChoices(session.internalUserId, choices as AppSource) });
		}
		if (keys.current) {
			// Only the page being edited moves; once tried, it stops being current
			// (kept with the others when the account already has a page), so the
			// next visit asks nothing.
			const adopted = await adoptGuestPage(session.internalUserId, keys.current);
			const page = await myPage(session.internalUserId);
			const others = adopted === "has-page" ? [keys.current, ...keys.others] : keys.others;
			return json({ ...page, adopted }, { cookie: keysCookie(request, { current: null, others }) });
		}
		return json(await myPage(session.internalUserId));
	} catch (e) {
		return errorResponse(e);
	}
}

/** Signed-out calls: the guest's own page, by the key in the cookie. */
async function guestPost(request: AppRequest, body: Record<string, unknown>, unauthorized: Response): Promise<Response> {
	const keys = guestKeys(request);
	const key = keys.current;
	const ip = clientIp(request.headers);
	const who = ip ?? "unknown";
	if (body.action === "open") {
		if (guestCheckoutRateLimited(`page-guest-open:${who}`, Date.now(), 30)) return json({ error: "Too many tries. Wait a few minutes." }, { status: 429 });
		if (!(await guestKeyOpensPage(body.key))) return json({ error: "That edit link doesn't open a page here." }, { status: 404 });
		return json({ ok: true }, { cookie: keysCookie(request, withCurrent(keys, body.key as string)) });
	}
	if (body.action === "switch") {
		const slot = typeof body.slot === "number" ? body.slot : -1;
		const to = keys.others[slot];
		if (!to) return json({ error: "That page isn't on this browser." }, { status: 404 });
		return json({ ok: true }, { cookie: keysCookie(request, withCurrent(keys, to)) });
	}
	if (body.action === "delete") {
		if (guestCheckoutRateLimited(`page-guest-delete:${who}`, Date.now(), 20)) return json({ error: "Too many tries. Wait a few minutes." }, { status: 429 });
		if (!(await deleteGuestPage(key))) return json({ error: "There's no page here to delete." }, { status: 404 });
		const [next, ...rest] = keys.others;
		return json({ ok: true }, { cookie: keysCookie(request, { current: next ?? null, others: rest }) });
	}
	// Nothing below is open to a visitor with no page here on a site that takes no guest pages.
	if (!key && !(await guestPagesAllowed()).allowed) return unauthorized;
	switch (body.action) {
		case "new": {
			if (!key) return json({ ok: true });
			if (keys.others.length + 1 >= GUEST_KEYS_PER_BROWSER) {
				return json({ error: `This browser keeps ${GUEST_KEYS_PER_BROWSER} guest pages. Delete one, or sign up.` }, { status: 400 });
			}
			return json({ ok: true }, { cookie: keysCookie(request, withCurrent(keys, null)) });
		}
		case "check":
			if (guestCheckoutRateLimited(`page-handle-check:${who}`, Date.now(), 120)) return json({ error: "Too many checks. Wait a few minutes." }, { status: 429 });
			return json(await checkGuestHandle(key, typeof body.handle === "string" ? body.handle : ""));
		case "claim": {
			if (guestCheckoutRateLimited(`page-handle-claim:${who}`, Date.now(), 10)) return json({ error: "Too many tries. Wait a few minutes." }, { status: 429 });
			const out = await claimGuestHandle(key, typeof body.handle === "string" ? body.handle : "", ip);
			return json({ result: out.result, handle: out.handle }, { cookie: out.key && out.key !== key ? keysCookie(request, { ...keys, current: out.key }) : undefined });
		}
		case "save": {
			if (guestCheckoutRateLimited(`page-guest-save:${who}`, Date.now(), 60)) return json({ error: "Too many saves. Wait a few minutes." }, { status: 429 });
			const out = await saveGuestPage(key, body.blocks, body.publish === true, ip);
			return json({ blocks: out.blocks }, { cookie: out.key !== key ? keysCookie(request, { ...keys, current: out.key }) : undefined });
		}
		default:
			return json({ error: "Unknown action." }, { status: 400 });
	}
}

export async function POST(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return json({ error: "Send an action." }, { status: 400 });
	if (!session.ok) {
		try {
			return await guestPost(request, body, session.response);
		} catch (e) {
			return errorResponse(e);
		}
	}
	const userId = session.internalUserId;
	try {
		if (body.action === "open") {
			// Signed in: the link's page moves to this account on the next GET.
			if (!(await guestKeyOpensPage(body.key))) return json({ error: "That edit link doesn't open a page here." }, { status: 404 });
			return json({ ok: true }, { cookie: keysCookie(request, withCurrent(guestKeys(request), body.key as string)) });
		}
		switch (body.action) {
			case "check":
				// Typed live, so allowed often; a script walking names is slowed.
				if (guestCheckoutRateLimited(`page-handle-check:${userId}`, Date.now(), 120)) {
					return Response.json({ error: "Too many checks. Wait a few minutes." }, { status: 429 });
				}
				return Response.json(await checkHandle(userId, typeof body.handle === "string" ? body.handle : ""));
			case "claim":
				if (guestCheckoutRateLimited(`page-handle-claim:${userId}`, Date.now(), 10)) {
					return Response.json({ error: "Too many tries. Wait a few minutes." }, { status: 429 });
				}
				return Response.json(await claimHandle(userId, typeof body.handle === "string" ? body.handle : ""));
			case "save":
				return Response.json({ blocks: await saveMyPage(userId, body.blocks, body.publish === true) });
			case "visitors":
				return Response.json({ visitorsOn: await setMemberVisitors(userId, body.on === true) });
			default:
				return Response.json({ error: "Unknown action." }, { status: 400 });
		}
	} catch (e) {
		return errorResponse(e);
	}
}
