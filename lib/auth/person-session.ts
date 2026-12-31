/**
 * What only the person themselves may do, never a worker box acting for them.
 *
 * A worker box's page is signed in as the user whose job it runs
 * (`/worker/authorize`), on a rented machine someone else owns. Its cookie says so
 * (`from: "box"`, lib/ghl/sso.ts). Such a session opens, saves and exports the person's
 * work and reports its jobs. It may not be turned into anything that lasts longer or
 * reaches further than the job: an API key, a desktop sign-in, a connected account or
 * store, a payment, a password, a team seat, the install's admin pages.
 *
 * A recorder or OBS link has no session to judge here: it signs nobody in, and its token is
 * read only by the routes its page needs (lib/recorder/request-user.ts,
 * lib/livestream/obs-ctx.ts).
 *
 * Two ways to ask, one rule:
 *
 *   - {@link boxSessionVerdict}: by address, for every request before any route answers
 *     (`updateSession` in lib/supabase/middleware.ts, which proxy.ts runs for both builds).
 *     {@link PERSON_ONLY_ROUTES} is the list. A new route that mints a credential, connects
 *     an account, takes money or changes who can sign in belongs on it.
 *   - {@link readPersonSession} / {@link personSessionRefusal}: inside a route or a server
 *     function, where there is no address to match (a `"use server"` action, a server
 *     function) or the route is worth checking twice (API keys, the desktop hand-off).
 *
 * A box's session carrying an API key or another bearer is still refused here: the cookie
 * is what says a box is asking.
 *
 * Nothing here has side effects, so the proxy can load it on any runtime and
 * test/person-session.test.ts can run it.
 */

import { readSessionCookiePayload, SESSION_COOKIE } from "@/lib/ghl/sso";

/** The body of the 403 a box's session gets. The same word the own-AI-key routes use. */
export const BOX_SESSION_REFUSAL = { error: "box_session" } as const;

/** True for a good session cookie that is a worker box's. False for a person's, and for none. */
export function isBoxSession(cookieValue: string | null | undefined, now: number = Date.now()): boolean {
	return readSessionCookiePayload(cookieValue, now)?.from === "box";
}

/**
 * The account a person's own sign-in names: null for no session, a bad one, and a worker
 * box's. Use in place of `readSessionCookie` wherever the answer must go to the person only.
 */
export function readPersonSession(cookieValue: string | null | undefined, now: number = Date.now()): string | null {
	const payload = readSessionCookiePayload(cookieValue, now);
	if (!payload || payload.from === "box") return null;
	return payload.userId;
}

/** The 403 to return when this cookie is a box's, else null (no cookie is the route's own 401). */
export function personSessionRefusal(cookieValue: string | null | undefined): Response | null {
	return isBoxSession(cookieValue) ? Response.json(BOX_SESSION_REFUSAL, { status: 403 }) : null;
}

type Rule = {
	/** The route, or the start of a family of routes (`/api/team` covers `/api/team/invites`). */
	path: string;
	/** `all`: every method. `write`: everything but GET, HEAD and OPTIONS (the editor reads the list). */
	methods: "all" | "write";
	/** Only this address, not the routes under it. */
	exact?: true;
};

const all = (path: string): Rule => ({ path, methods: "all" });
const write = (path: string): Rule => ({ path, methods: "write" });
const writeExactly = (path: string): Rule => ({ path, methods: "write", exact: true });

/**
 * Routes a box's session may not call. Reads the editor itself makes while it works
 * (which accounts are connected, which stores) stay open; what is closed is making,
 * changing or reading a credential, and anything about the account itself.
 */
export const PERSON_ONLY_ROUTES: readonly Rule[] = [
	// Credentials that outlive the session.
	all("/api/api-keys"),
	all("/api/auth/desktop/handoff"),
	all("/api/oauth/authorize"),
	all("/api/ghl/external-auth/authorize"),
	all("/api/ghl/external-auth/consent"),
	all("/api/ext-auth/authorize"),
	all("/api/ext-auth/consent"),
	all("/api/recorder/token"),
	// The account: its password, its other sessions, everything it holds, its newsletter.
	all("/api/auth/password/set"),
	all("/api/auth/sessions/revoke"),
	all("/api/account/export"),
	write("/api/account/newsletter"),
	// The person's own keys and machines. The GPU machine's answer carries its key.
	all("/api/user/ai-keys"),
	// The account's key through the person's own session. Not job-complete beside it: a box page
	// runs a queued job there on the job's one-job pass (lib/llm/own-keys/job-pass.ts), never the cookie.
	all("/api/llm/own-key/complete"),
	all("/api/user/gpu-machine"),
	write("/api/user/provider-credentials"),
	write("/api/user/compute-connections"),
	write("/api/user/own-cloud"),
	write("/api/user/tool-servers"),
	all("/api/user/tool-servers/oauth"),
	write("/api/keys"),
	// Connected stores and accounts: connecting, disconnecting, sharing.
	write("/api/storage/connections"),
	write("/api/storage/output-destination"),
	all("/api/dropbox/auth"),
	all("/api/dropbox/callback"),
	all("/api/google-drive/auth"),
	all("/api/google-drive/callback"),
	write("/api/social-connections"),
	all("/api/social-connections/oauth-proxy"),
	write("/api/posting/connections"),
	all("/api/fredirect/connect"),
	all("/api/fredirect/callback"),
	write("/api/fredirect/connection"),
	all("/api/ae/link/start"),
	all("/api/ae/link/callback"),
	write("/api/ae/link"),
	// A site's link to the account: unlinking, and the form that approves one. A site's
	// launch and the first step of linking are signed by the site and use no session.
	writeExactly("/api/hosts/link"),
	all("/api/hosts/link/confirm"),
	// HighLevel: connecting a location, or cutting one off.
	all("/api/ghl/auth/start"),
	all("/api/ghl/auth/select-locations"),
	all("/api/ext-connect/start"),
	all("/api/ext-connect/select-locations"),
	write("/api/ghl/me"),
	write("/api/ghl/disconnect-user"),
	write("/api/ghl/auto-link"),
	write("/api/ghl/locations/activate"),
	// Money.
	all("/api/payments"),
	all("/api/paypal/orders"),
	all("/api/paypal/subscriptions"),
	all("/api/stripe/checkout"),
	all("/api/highlevel-payments/checkout"),
	all("/api/access/claim"),
	write("/api/affiliates"),
	// Who else may get in: seats, invitations, shares.
	write("/api/team"),
	write("/api/objects/invites"),
	write("/api/objects/shares"),
	// The install's owner.
	all("/admin"),
	all("/api/admin"),
	all("/api/setup"),
	all("/api/site/settings"),
	all("/api/site/dev-key"),
	all("/api/site/plugins/review"),
	all("/api/access/admin"),
	all("/api/affiliates/admin"),
	all("/api/pages/admin"),
	all("/api/highlevel-workflows/paid-admin"),
];

/**
 * Server tools a box's session may not run through `POST /api/mcp/invoke`: each hands back
 * a link that works without a sign-in and outlives the box's session (the recorder, the OBS
 * player), which the routes that make the same links already refuse (`sessionMayMintLinks`).
 */
export const PERSON_ONLY_TOOLS: ReadonlySet<string> = new Set(["account_record_link", "livestream_obs_link"]);

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * `//API//Api-Keys/` → `/api/api-keys`: the form the rules are written in. The router
 * matches addresses without regard to case, doubled or trailing slashes, and reads an
 * escaped letter as the letter, so none of those may step around a rule.
 */
export function personRulePath(pathname: string): string {
	let path = pathname;
	try {
		path = decodeURIComponent(pathname);
	} catch {
		// Not valid escaping: matched as written.
	}
	const collapsed = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
	return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/** Whether a rule closes this address and method to a box's session. */
export function isPersonOnlyRoute(pathname: string, method: string): boolean {
	const path = personRulePath(pathname);
	const safe = SAFE_METHODS.has(method.toUpperCase());
	for (const rule of PERSON_ONLY_ROUTES) {
		if (path !== rule.path && (rule.exact || !path.startsWith(`${rule.path}/`))) continue;
		if (rule.methods === "all" || !safe) return true;
	}
	return false;
}

/** What the verdict reads of a request. An AppRequest (src/web/http.ts) fits. */
export type PersonGuardedRequest = {
	method: string;
	nextUrl: { pathname: string };
	cookies: { get(name: string): { value: string } | undefined };
};

/**
 * Whether to refuse this request: it carries a worker box's session and asks for something
 * only the person may. OPTIONS is never refused (a preflight carries no cookie anyway).
 * Refused requests get a 403 with {@link BOX_SESSION_REFUSAL}.
 */
export function boxSessionVerdict(request: PersonGuardedRequest, now: number = Date.now()): { refuse: boolean } {
	const method = request.method.toUpperCase();
	if (method === "OPTIONS") return { refuse: false };
	if (!isPersonOnlyRoute(request.nextUrl.pathname, method)) return { refuse: false };
	return { refuse: isBoxSession(request.cookies.get(SESSION_COOKIE)?.value, now) };
}
