/**
 * Own-account linking: a host user on a connected site chooses to do
 * cloud work on their own Action Editor account (tier "own"). This is also how
 * someone who already uses Action Editor through HighLevel or the desktop app
 * shows up on a WordPress site with their own files and plan.
 *
 * A link needs two proofs at the same time, and a person's explicit yes:
 *   1. the site says who the host user is: a fresh site-signed token with
 *      `purpose: "link"` (integrations/hosts/launch-token.ts format). A launch token
 *      cannot link and a link token cannot launch;
 *   2. the Action Editor account is signed in top-level on actioneditor.com
 *      (the first-party session cookie), never inside a frame;
 *   and the confirm page shows the site address, the host user's name and
 *   role and the Action Editor email, and links only when "Link" is pressed.
 *
 * Threat model (why the request is bound to one browser):
 *   - Stolen request. Until 2026-11-17 start answered /host/link?t=<ticket>, a
 *     15-minute bearer URL. Whoever saw it (browser history sync, a shared
 *     screen, a logged proxy, someone over the shoulder) could open it signed
 *     in as themselves and link the victim's host user to THEIR account;
 *     the victim's "own account" launches then run there and the thief sees the
 *     work. Now nothing that can confirm a link ever sits in a URL: the request
 *     lives in an HttpOnly cookie on actioneditor.com, set by a top-level
 *     first-party response, and /host/link and the confirm route read only that
 *     cookie. A browser without it (B) cannot use what browser A started. The
 *     JSON variant hands the editor a code instead, which is single use, lives
 *     60 s, travels only in POST bodies, and becomes the cookie when exchanged.
 *   - Lure (the reverse). Someone who holds a site's key (its admin) or can log
 *     in as a host user there starts a link for that host user and
 *     gets a victim to confirm it: the victim's plan pays for, and the victim's
 *     files serve, whoever acts as that host user; the site's admins can
 *     always act as any of its users (they can sign launch tokens). Browser
 *     binding does not help here: the attacker's own page can make the
 *     victim's browser post the form, so the victim's browser holds the cookie
 *     legitimately. There is no trustworthy "arrived from the site" signal
 *     either: in a lure the attacker IS the site (Origin/Referer are theirs to
 *     set). What stands against it is consent that cannot be clicked through:
 *     the page says in plain words that this host user and the site's
 *     admins will use YOUR plan and files, the account must type the site's
 *     host and path to approve, the page cannot be framed, and the link shows in the
 *     account's own list (GET /api/hosts/links) where it can be removed.
 *   - Stolen site identity. Before 2026-11-17 any account could re-key a
 *     connected URL (an OAuth redirect URI on the site's origin was taken as
 *     proof; it proves nothing) and then sign tokens as that site for its
 *     linked users. Now a site's key changes only with a signature by its
 *     current key or a fresh pull proof from its URL, every key change clears
 *     the site's links, and unverified sites cannot link at all.
 *   - Not prevented: a site admin linking one of their host users to an
 *     account the admin controls (the site vouches for its users' identity by
 *     design); someone who can read this browser's cookies or a proxy that
 *     terminates TLS; a person who reads the warning, types the host and links
 *     anyway.
 *
 * Flow:
 *   a. In the editor opened from the site, or in wp-admin, the host user
 *      presses "Use my Action Editor account". The plugin mints a link token
 *      for the current host user (snippet below), from a REST route that
 *      checks the user's WordPress nonce/cookie, at the moment of the press.
 *   b. POST /api/hosts/link/start, one of:
 *      - wp-admin (form): a TOP-LEVEL form post (target _top/_blank, never
 *        into a frame) `token=<link token>` → 303 to /host/link with
 *        Set-Cookie ae_host_link (the bound ticket). Start checks the signature,
 *        audience, times and purpose against the site's key, that the site is
 *        connected and allows own accounts, and uses up the token's jti.
 *      - editor (JSON, same origin, the editor may itself be framed on the
 *        site): `{ token }` → 200 `{ code, codeExpiresAt, action, site, hostUser }`.
 *        The editor then makes the code a top-level request by submitting a
 *        form `code=<code>` with method POST to `action` (this same route)
 *        and target a new window, which answers like the wp-admin form.
 *        The code works once, within 60 s, and only from our own Origin.
 *      The bound ticket (HMAC-signed, 10 minutes) names the site, the WordPress
 *      user and the token's jti; nothing is linked yet. It is set twice, as
 *      HttpOnly, SameSite=Lax cookies scoped to Path=/host/link and
 *      Path=/api/hosts/link/confirm (Secure on https). Being set by a
 *      top-level navigation's response, it is stored even when the post came
 *      from another site (RFC 6265bis §5.7 step 18.3), and Lax sends it on the
 *      303's GET (a top-level navigation with a safe method, §5.6.7.1).
 *   c. /host/link (never framed, no query): not signed in → /login?next=/host/link
 *      (the cookie waits). Signed in → the confirm page, with a confirm ticket
 *      signed for this account, the bound ticket and the account currently
 *      linked (if any), good for 5 minutes and never past the bound ticket.
 *   d. The form posts to POST /api/hosts/link/confirm (Origin must be ours;
 *      the bound ticket comes from the cookie, never the form; the confirm
 *      ticket must be for the signed-in account and that bound ticket, so a
 *      form posted from another site, another browser or by another account is
 *      refused). "Link" needs `site` = the site's host and path typed by the person,
 *      re-checks the site, uses up `link_confirm:<jti>` (one link per token),
 *      records the host user and sets user_id, only if the link is still
 *      what the page showed (compare-and-set). "Cancel" changes nothing. Both
 *      clear the cookie.
 *   e. The next launch with tier "own" runs on the linked account
 *      (integrations/hosts/launch.ts). Unlinking (by the account, or by the site
 *      owner) or revoking the site drops it back to free at the next launch.
 *
 * Rules:
 *   - An unverified site (it never proved it holds its key at its URL, see
 *     integrations/hosts/proof.ts) refuses linking: `site_unverified`. Anyone
 *     can connect an unreachable URL with a key of their own, so such a site's
 *     word about who its users are is worth nothing to someone else's plan.
 *   - Tokens carry `url` (the site's home URL) and it must match the URL the
 *     site is connected with (integrations/hosts/launch-token.ts).
 *   - account_mode "site" refuses linking; "site_plus_own" and "own" allow it.
 *   - One host user ↔ one account per site (the row's primary key); one
 *     account may be linked from many sites and many host users. Linking a
 *     host user that is already linked to another account replaces that
 *     link only through this same confirm page, which says so first.
 *   - Linking to the account that owns the site connection needs the
 *     `actioneditor_manage` capability in the token: otherwise any site user
 *     who once got a session on the owner's account (tier "site") could make
 *     the owner's plan theirs without the role's credit cap.
 *   - Visitors (sub "0") cannot link.
 *
 * Link token: the launch-token format, payload as there with
 *     purpose "link"   required
 *     tier    "own"    (required by the format; not used here)
 *     name    string   optional display name, ≤ 100 chars, shown on the confirm page
 *
 * PHP for the plugin (uses actioneditor_b64url() and the stored secret key from
 * the launch-token snippet):
 *
 *     function actioneditor_link_token( $connection_id, WP_User $user, $aud = 'https://www.actioneditor.com' ) {
 *         $now     = time();
 *         $payload = array(
 *             'iss'     => $connection_id,
 *             'url'     => untrailingslashit( home_url() ),
 *             'sub'     => (string) $user->ID,
 *             'role'    => $user->roles ? (string) reset( $user->roles ) : 'subscriber',
 *             'caps'    => array_values( array_filter(
 *                 array( 'actioneditor_use', 'actioneditor_use_cloud', 'actioneditor_manage' ),
 *                 array( $user, 'has_cap' )
 *             ) ),
 *             'tier'    => 'own',
 *             'purpose' => 'link',
 *             'name'    => mb_substr( wp_strip_all_tags( $user->display_name ), 0, 100 ),
 *             'aud'     => $aud,
 *             'iat'     => $now,
 *             'exp'     => $now + 120,
 *             'jti'     => actioneditor_b64url( random_bytes( 18 ) ),
 *         );
 *         $body   = actioneditor_b64url( wp_json_encode( $payload ) );
 *         $secret = base64_decode( get_option( 'actioneditor_site_secret_key' ) );
 *         $sig    = sodium_crypto_sign_detached( $body, $secret );
 *         sodium_memzero( $secret );
 *         return $body . '.' . actioneditor_b64url( $sig );
 *     }
 *
 *     // Only for the logged-in user themself, behind a REST nonce / capability check:
 *     // $token = actioneditor_link_token( get_option( 'actioneditor_site_id' ), wp_get_current_user() );
 *
 * Pure apart from the injected stores; tickets are signed with injected
 * sign/verify (the routes pass signState/verifyState, GHL_SHARED_SECRET).
 */

import { createHash, randomBytes } from "node:crypto";
import { siteLabel } from "./external-id";
import { decodeLaunchTokenUnverified, HOST_USER_ID, verifyLaunchToken } from "./launch-token";
import type { HostLinkStore, HostUserLink } from "./link-store";
import type { HostAccountMode, HostConnection, HostStore } from "./store";

/** The bound ticket (the ae_host_link cookie): covers a sign-in on the way. */
export const LINK_BOUND_TICKET_TTL_MS = 10 * 60 * 1000;
/** The editor's handoff code: a bearer, so single use and short. */
export const LINK_CODE_TTL_MS = 60 * 1000;
export const LINK_CONFIRM_TICKET_TTL_MS = 5 * 60 * 1000;
/** The capability that lets a host user link to the site owner's own account. */
export const MANAGE_CAP = "actioneditor_manage";

export type Sign = (data: unknown) => string;
export type Verify = (signed: string | null | undefined) => unknown;

export interface LinkDeps {
	sites: Pick<HostStore, "getConnection" | "recordLaunchNonce" | "touchHostUser">;
	links: HostLinkStore;
}

export type LinkResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string; message: string };

const err = (status: number, error: string, message: string) => ({ ok: false as const, status, error, message });

/** Who is being linked; the same fields in the bound ticket and the code. */
interface LinkRequestFields {
	/** site id */
	s: string;
	/** the host's user id */
	w: string;
	/** the user's role on the host */
	r: string;
	/** display name */
	n: string | null;
	/** has actioneditor_manage */
	m: boolean;
	/** the link token's jti */
	j: string;
	exp: number;
}

/**
 * Lives only in the ae_host_link cookie. The kind is new on 2026-11-17: the old
 * URL start tickets (`wp_link_start`) are refused everywhere.
 */
interface BoundTicket extends LinkRequestFields {
	k: "host_link_bound";
}

/** The editor's handoff code: exchanged once, within 60 s, for the cookie. */
interface HandoffCode extends LinkRequestFields {
	k: "host_link_code";
	/** random id, used up on exchange */
	i: string;
}

interface ConfirmTicket {
	k: "host_link_confirm";
	/** signed-in account */
	u: string;
	/** sha256 of the bound ticket */
	t: string;
	/** account linked when the page was shown (null = none) */
	p: string | null;
	exp: number;
}

export interface LinkSubject {
	site: { id: string; hostAppId: string; url: string; name: string | null };
	hostUser: { id: string; role: string; name: string | null };
}

export function linkingAllowed(mode: HostAccountMode): boolean {
	return mode === "site_plus_own" || mode === "own";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Drop control characters, trim and cap a display name. */
function cleanName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const s = [...raw]
		.filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127)
		.join("")
		.trim()
		.slice(0, 100);
	return s || null;
}

/** The optional `name` claim; read only after the signature checked out (it is covered by it). */
function signedName(token: string): string | null {
	try {
		const json = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
		return cleanName(json?.name);
	} catch {
		return null;
	}
}

function siteRefusal(site: HostConnection | null): LinkResult<never> | null {
	if (!site) return err(404, "unknown_site", "This site is not connected to Action Editor.");
	if (site.revokedAt !== null) return err(410, "site_revoked", "This site was disconnected from Action Editor.");
	if (site.verifiedAt === null) {
		return err(
			403,
			"site_unverified",
			"This site has not proved its address to Action Editor, so accounts cannot be linked to it. Its admin can reconnect it from a publicly reachable address.",
		);
	}
	if (!linkingAllowed(site.accountMode)) {
		return err(403, "linking_disabled", "This site's admin has set everyone to use the site's account.");
	}
	return null;
}

function subjectOf(site: HostConnection, t: LinkRequestFields): LinkSubject {
	return { site: { id: site.id, hostAppId: site.hostAppId, url: site.externalId, name: site.name }, hostUser: { id: t.w, role: t.r, name: t.n } };
}

/**
 * What a person types to approve a link: the site's host and path, lower-case,
 * no scheme, no www., no trailing slash ("example.com/blog2"). The path matters:
 * two sites on one origin (a subdirectory multisite, or WordPress in a folder)
 * are different sites and must not be approved by the same word.
 */
/** Whether what was typed names the site: its host and path, with or without www., a scheme or a trailing slash. */
export function typedSiteMatches(typed: unknown, siteUrl: string): boolean {
	if (typeof typed !== "string" || typed.length > 600) return false;
	const t = typed
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/\/+$/, "")
		.replace(/^www\./, "");
	return t !== "" && t === siteLabel(siteUrl);
}

export type LinkHandoff =
	/** wp-admin form: the route sets `cookie` and redirects. */
	| { kind: "cookie"; cookie: string; expiresAt: number }
	/** editor JSON: the route answers `code`; the editor posts it top-level. */
	| { kind: "code"; code: string; expiresAt: number };

/** Step b: a site-signed link token → the cookie (form) or a handoff code (JSON). */
export async function startLink(
	deps: LinkDeps,
	args: { token: unknown; audiences: readonly string[]; nowMs: number; sign: Sign; handoff: "cookie" | "code" },
): Promise<LinkResult<LinkSubject & { handoff: LinkHandoff }>> {
	const claimed = decodeLaunchTokenUnverified(args.token);
	if (!claimed) return err(400, "malformed", "The link token is not readable.");
	const site = await deps.sites.getConnection(claimed.iss);
	if (!site) return err(401, "unknown_site", "This site is not connected to Action Editor.");
	if (site.revokedAt !== null) return err(401, "site_revoked", "This site was disconnected from Action Editor.");

	const verified = verifyLaunchToken(args.token, {
		publicKey: site.publicKey,
		audience: args.audiences,
		nowSec: Math.floor(args.nowMs / 1000),
		hostAppId: site.hostAppId,
		externalId: site.externalId,
		purpose: "link",
	});
	if (!verified.ok) return err(401, verified.error, "The site's link token was refused.");
	const p = verified.payload;
	if (p.sub === "0") return err(400, "visitor_cannot_link", "Log in to the site first.");
	const refused = siteRefusal(site);
	if (refused) return refused;
	if (!(await deps.sites.recordLaunchNonce(p.jti, site.id, (p.exp + 120) * 1000))) {
		return err(401, "replayed", "This link token was already used. Press the button on your site again.");
	}

	const fields: Omit<LinkRequestFields, "exp"> = {
		s: site.id,
		w: p.sub,
		r: p.role,
		n: signedName(args.token as string),
		m: p.caps.includes(MANAGE_CAP),
		j: p.jti,
	};
	const subject = subjectOf(site, { ...fields, exp: 0 });
	if (args.handoff === "code") {
		const expiresAt = args.nowMs + LINK_CODE_TTL_MS;
		const c: HandoffCode = { k: "host_link_code", i: randomBytes(18).toString("base64url"), ...fields, exp: expiresAt };
		return { ok: true, value: { ...subject, handoff: { kind: "code", code: args.sign(c), expiresAt } } };
	}
	const expiresAt = args.nowMs + LINK_BOUND_TICKET_TTL_MS;
	const b: BoundTicket = { k: "host_link_bound", ...fields, exp: expiresAt };
	return { ok: true, value: { ...subject, handoff: { kind: "cookie", cookie: args.sign(b), expiresAt } } };
}

function readFields(d: Partial<LinkRequestFields>, nowMs: number): boolean {
	if (typeof d.s !== "string" || typeof d.w !== "string" || typeof d.r !== "string" || typeof d.j !== "string") return false;
	if (typeof d.m !== "boolean" || (d.n !== null && typeof d.n !== "string")) return false;
	return typeof d.exp === "number" && nowMs <= d.exp;
}

function readSigned<T extends { k: string }>(verify: Verify, signed: unknown, kind: T["k"]): Partial<T> | null {
	if (typeof signed !== "string" || !signed || signed.length > 4096) return null;
	const d = verify(signed) as Partial<T> | null;
	return d && typeof d === "object" && d.k === kind ? d : null;
}

function readBoundTicket(verify: Verify, ticket: unknown, nowMs: number): BoundTicket | null {
	const d = readSigned<BoundTicket>(verify, ticket, "host_link_bound");
	return d && readFields(d, nowMs) ? (d as BoundTicket) : null;
}

const expiredTicket = () =>
	err(400, "invalid_ticket", "This link request expired, was changed or was started in another browser. Press the button on your site again.");

/**
 * Step b, editor variant: the handoff code, posted by a top-level form in the
 * new window → the cookie. Single use (`link_code:<id>`), 60 s.
 */
export async function exchangeLinkCode(
	deps: LinkDeps,
	args: { code: unknown; nowMs: number; sign: Sign; verify: Verify },
): Promise<LinkResult<LinkSubject & { cookie: string; expiresAt: number }>> {
	const d = readSigned<HandoffCode>(args.verify, args.code, "host_link_code");
	if (!d || typeof d.i !== "string" || !readFields(d, args.nowMs)) {
		return err(400, "invalid_code", "This link request expired. Press the button on your site again.");
	}
	const c = d as HandoffCode;
	const site = await deps.sites.getConnection(c.s);
	const refused = siteRefusal(site);
	if (refused) return refused;
	const s = site as HostConnection;
	if (!(await deps.links.consumeOnce(`link_code:${c.i}`, s.id, c.exp + 60_000))) {
		return err(409, "code_used", "This link request was already opened. Press the button on your site again.");
	}
	const expiresAt = args.nowMs + LINK_BOUND_TICKET_TTL_MS;
	const b: BoundTicket = { k: "host_link_bound", s: c.s, w: c.w, r: c.r, n: c.n, m: c.m, j: c.j, exp: expiresAt };
	return { ok: true, value: { ...subjectOf(s, b), cookie: args.sign(b), expiresAt } };
}

function ownerRefusal(site: HostConnection, userId: string, t: LinkRequestFields): LinkResult<never> | null {
	if (userId === site.ownerUserId && !t.m) {
		return err(
			403,
			"owner_account_needs_manage",
			"This is the account that connected the site. Only a site user who manages Action Editor on the site can link to it.",
		);
	}
	return null;
}

export interface ConfirmPage extends LinkSubject {
	/** Already linked to the signed-in account: nothing to confirm. */
	alreadyLinked: boolean;
	/** Linked to a different account now; confirming replaces that link. */
	replacesOtherAccount: boolean;
	/** What the person types to approve (the site's host and path, no www.). */
	typeToConfirm: string;
	/** Null when `alreadyLinked`. */
	confirmTicket: string | null;
}

/** Step c: what the confirm page shows to the signed-in account, and its ticket. `linkCookie` is the ae_host_link cookie. */
export async function prepareLinkConfirm(
	deps: LinkDeps,
	args: { linkCookie: unknown; userId: string; nowMs: number; sign: Sign; verify: Verify },
): Promise<LinkResult<ConfirmPage>> {
	const t = readBoundTicket(args.verify, args.linkCookie, args.nowMs);
	if (!t) return expiredTicket();
	const site = await deps.sites.getConnection(t.s);
	const refused = siteRefusal(site) ?? (site ? ownerRefusal(site, args.userId, t) : null);
	if (refused) return refused;
	const s = site as HostConnection;
	const row = await deps.links.getHostUser(s.id, t.w);
	const current = row?.userId ?? null;
	const subject = subjectOf(s, t);
	const typeToConfirm = siteLabel(s.externalId);
	if (current === args.userId) {
		return {
			ok: true,
			value: { ...subject, alreadyLinked: true, replacesOtherAccount: false, typeToConfirm, confirmTicket: null },
		};
	}
	const c: ConfirmTicket = {
		k: "host_link_confirm",
		u: args.userId,
		t: sha256(args.linkCookie as string),
		p: current,
		exp: Math.min(args.nowMs + LINK_CONFIRM_TICKET_TTL_MS, t.exp),
	};
	return {
		ok: true,
		value: {
			...subject,
			alreadyLinked: false,
			replacesOtherAccount: current !== null,
			typeToConfirm,
			confirmTicket: args.sign(c),
		},
	};
}

/** Step d: the confirm form's post. `linkCookie` comes from the cookie, never the form. */
export async function confirmLink(
	deps: LinkDeps,
	args: {
		linkCookie: unknown;
		confirmTicket: unknown;
		userId: string;
		decision: unknown;
		/** What the person typed; must name the site's host and path to approve. */
		typedSite: unknown;
		nowMs: number;
		verify: Verify;
	},
): Promise<LinkResult<LinkSubject & { status: "linked" | "cancelled"; replaced: boolean }>> {
	const t = readBoundTicket(args.verify, args.linkCookie, args.nowMs);
	if (!t) return expiredTicket();
	const c = readSigned<ConfirmTicket>(args.verify, args.confirmTicket, "host_link_confirm");
	if (!c || typeof c.exp !== "number" || args.nowMs > c.exp) return expiredTicket();
	// Made for another browser's request: refuse.
	if (c.t !== sha256(args.linkCookie as string) || (c.p !== null && typeof c.p !== "string")) return expiredTicket();
	// Made for another account: refuse.
	if (c.u !== args.userId) {
		return err(403, "wrong_account", "This page was opened for another Action Editor account. Start again.");
	}
	const site = await deps.sites.getConnection(t.s);
	if (args.decision !== "approve") {
		if (!site) return err(404, "unknown_site", "This site is not connected to Action Editor.");
		return { ok: true, value: { ...subjectOf(site, t), status: "cancelled", replaced: false } };
	}
	const refused = siteRefusal(site) ?? (site ? ownerRefusal(site, args.userId, t) : null);
	if (refused) return refused;
	const s = site as HostConnection;
	if (!typedSiteMatches(args.typedSite, s.externalId)) {
		return err(
			400,
			"site_not_typed",
			`To link, type the site's address (${siteLabel(s.externalId)}) exactly as shown. Nothing was linked.`,
		);
	}
	if (!(await deps.links.consumeOnce(`link_confirm:${t.j}`, s.id, t.exp + 60_000))) {
		return err(409, "already_used", "This link request was already used. Press the button on your site again.");
	}
	await deps.sites.touchHostUser(s.id, t.w, t.r, args.nowMs);
	const expected = c.p ?? null;
	const set = await deps.links.setLink({
		connectionId: s.id,
		hostUserId: t.w,
		userId: args.userId,
		expectedUserId: expected,
		linkedAt: args.nowMs,
		displayName: t.n,
	});
	if (!set) {
		return err(409, "link_changed", "This user's link changed while the page was open. Start again.");
	}
	return { ok: true, value: { ...subjectOf(s, t), status: "linked", replaced: expected !== null } };
}

export interface MyLink {
	connectionId: string;
	hostAppId: string;
	/** The connection's external id (for a site_key app, the site's address). */
	externalId: string;
	siteName: string | null;
	siteRevoked: boolean;
	/** False when the site's admin later switched to site accounts only, or the site is unverified. */
	ownAllowed: boolean;
	hostUserId: string;
	hostUserName: string | null;
	role: string;
	linkedAt: number | null;
	lastSeen: number;
}

/** GET /api/hosts/links: the host users linked to this account. */
export async function listMyLinks(deps: LinkDeps, userId: string): Promise<MyLink[]> {
	const rows = await deps.links.listLinksForUser(userId);
	const sites = new Map<string, HostConnection | null>();
	const out: MyLink[] = [];
	for (const r of rows) {
		if (!sites.has(r.connectionId)) sites.set(r.connectionId, await deps.sites.getConnection(r.connectionId));
		const site = sites.get(r.connectionId);
		if (!site) continue;
		out.push({
			connectionId: site.id,
			hostAppId: site.hostAppId,
			externalId: site.externalId,
			siteName: site.name,
			siteRevoked: site.revokedAt !== null,
			ownAllowed: linkingAllowed(site.accountMode) && site.verifiedAt !== null,
			hostUserId: r.hostUserId,
			hostUserName: r.displayName,
			role: r.role,
			linkedAt: r.linkedAt,
			lastSeen: r.lastSeen,
		});
	}
	return out;
}

function readIds(connectionId: unknown, hostUserId: unknown): { connectionId: string; hostUserId: string } | null {
	if (typeof connectionId !== "string" || !connectionId || connectionId.length > 64) return null;
	if (typeof hostUserId !== "string" || !HOST_USER_ID.test(hostUserId)) return null;
	return { connectionId, hostUserId };
}

/** DELETE /api/hosts/link: the account removes one of its own links. */
export async function unlinkByUser(
	deps: LinkDeps,
	args: { userId: string; connectionId: unknown; hostUserId: unknown },
): Promise<LinkResult<{ connectionId: string; hostUserId: string }>> {
	const ids = readIds(args.connectionId, args.hostUserId);
	if (!ids) return err(400, "invalid_request", "connectionId and hostUserId are required.");
	// Someone else's link answers like a missing one.
	if (!(await deps.links.clearLink(ids.connectionId, ids.hostUserId, args.userId))) {
		return err(404, "not_found", "No such link on this account.");
	}
	return { ok: true, value: ids };
}

export interface SiteLink {
	hostUserId: string;
	hostUserName: string | null;
	role: string;
	linkedAt: number | null;
	lastSeen: number;
}

/**
 * GET /api/hosts/connections/links: the site owner sees which host users
 * linked an own account, not which account (that is the person's business).
 */
export async function listSiteLinks(
	deps: LinkDeps,
	args: { ownerUserId: string; connectionId: unknown },
): Promise<LinkResult<{ connectionId: string; links: SiteLink[] }>> {
	if (typeof args.connectionId !== "string" || !args.connectionId) return err(400, "invalid_request", "connectionId is required.");
	const site = await deps.sites.getConnection(args.connectionId);
	if (!site || site.ownerUserId !== args.ownerUserId) return err(404, "not_found", "No such connected site.");
	const rows: HostUserLink[] = await deps.links.listLinksForConnection(site.id);
	return {
		ok: true,
		value: {
			connectionId: site.id,
			links: rows.map((r) => ({
				hostUserId: r.hostUserId,
				hostUserName: r.displayName,
				role: r.role,
				linkedAt: r.linkedAt,
				lastSeen: r.lastSeen,
			})),
		},
	};
}

/** DELETE /api/hosts/connections/links: the site owner removes a host user's link. */
export async function unlinkBySiteOwner(
	deps: LinkDeps,
	args: { ownerUserId: string; connectionId: unknown; hostUserId: unknown },
): Promise<LinkResult<{ connectionId: string; hostUserId: string }>> {
	const ids = readIds(args.connectionId, args.hostUserId);
	if (!ids) return err(400, "invalid_request", "connectionId and hostUserId are required.");
	const site = await deps.sites.getConnection(ids.connectionId);
	if (!site || site.ownerUserId !== args.ownerUserId) return err(404, "not_found", "No such connected site.");
	if (!(await deps.links.clearLink(site.id, ids.hostUserId))) {
		return err(404, "not_found", "That user has no linked account.");
	}
	return { ok: true, value: ids };
}
