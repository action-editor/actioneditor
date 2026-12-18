/**
 * The host session: a narrow credential for work a host user (a WordPress
 * user, …) does in the hosted editor (/host/editor), issued by POST /api/hosts/launch.
 * It is NOT an Action Editor login and never becomes one.
 *
 * Design (bearer token, not a cookie):
 * - The launch response carries `sessionToken`; the editor page keeps it in
 *   memory (or the tab's sessionStorage, as it already keeps the site's REST
 *   token) and sends it in the `X-AE-Host-Session` header. Nothing is set in the
 *   cookie jar, so there is no `ae_session` to collide with in own-window
 *   (top-level) mode, nothing for Safari/Firefox third-party cookie rules to
 *   drop in a frame on a public page, and no CSRF: a browser never attaches it
 *   on its own. The cost is that a page script (XSS) can read it — but a
 *   script on that page could already spend a cookie session — and media a
 *   tag loads by URL needs signed URLs, not this header.
 * - Format `aehs1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`. The HMAC
 *   key is derived from GHL_SHARED_SECRET with a fixed label, so this is never a
 *   valid `signState` string (ae_session, OAuth state, grants) and no
 *   `signState` string is ever a valid host session. The claims also have no
 *   `userId` field, and the header is read only by {@link requireHostSession}.
 * - Claims: app (host app id), cid (connection id), hu (the host's user id),
 *   role, caps, tier, bill (account that pays: the owner for "site", linked
 *   account for "own", null for "free"), kid (fingerprint of the connection's
 *   public key), iat, exp
 *   (≤ {@link HOST_SESSION_MAX_AGE_SEC}), jti.
 * - Every check re-reads the connection: revoked (which is also what a verified
 *   claim by another account does to the row it supersedes), re-keyed (kid
 *   differs: any key change, by rotation or by proof), the owner changed, the
 *   account mode or site billing no longer allows the tier, or (for "own") the link is gone
 *   (every key change clears the site's links) or the site is unverified —
 *   each ends the session at once, not at `exp`.
 * - Allow-list: a route accepts it only by calling requireHostSession
 *   itself. No shared "current user" helper reads it.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolveHostBillingUser } from "./billing";
import { HOST_APP_ID } from "./apps";
import { HOST_SESSION_HEADER_NAME } from "./cloud-routes";
import { HOST_USER_ID, type LaunchTier } from "./launch-token";
import type { HostConnection, HostStore } from "./store";

/** Request header the editor sends the token in. */
export const HOST_SESSION_HEADER = HOST_SESSION_HEADER_NAME.toLowerCase();
export const HOST_SESSION_PREFIX = "aehs1";
/** A host session lasts four hours; the host signs a new launch after that. */
export const HOST_SESSION_MAX_AGE_SEC = 4 * 60 * 60;
const MAX_TOKEN_LENGTH = 4096;
const KEY_LABEL = "action-editor:host-session:v1";
const TIERS = new Set<LaunchTier>(["free", "site", "own"]);

export interface HostSessionClaims {
	typ: "host_session";
	app: string;
	cid: string;
	hu: string;
	role: string;
	caps: string[];
	tier: LaunchTier;
	bill: string | null;
	kid: string;
	iat: number;
	exp: number;
	jti: string;
}

export interface HostSession {
	hostAppId: string;
	connectionId: string;
	hostUserId: string;
	role: string;
	caps: string[];
	/** Account cloud work is charged to; null for tier "free" (browser-only). */
	billingUserId: string | null;
	tier: LaunchTier;
	/** Epoch ms. */
	expiresAt: number;
}

export type HostSessionError =
	| "missing"
	| "malformed"
	| "bad_signature"
	| "no_secret"
	| "expired"
	| "bad_claims"
	| "unknown_site"
	| "site_revoked"
	| "site_rekeyed"
	| "tier_withdrawn";

export type HostSessionResult = { ok: true; session: HostSession } | { ok: false; error: HostSessionError };

/** Short fingerprint of a site's public key: a re-key (e.g. after a leaked key) ends every session. */
export function sitePublicKeyId(publicKey: string): string {
	return createHash("sha256").update(publicKey).digest("base64url").slice(0, 22);
}

function sessionKey(secret: string | undefined): Buffer | null {
	if (!secret) return null;
	return createHmac("sha256", secret).update(KEY_LABEL).digest();
}

function mac(key: Buffer, signedPart: string): Buffer {
	return createHmac("sha256", key).update(signedPart).digest();
}

/** Sign a host session. Null when there is no signing secret (GHL_SHARED_SECRET). */
export function issueHostSession(
	input: {
		hostAppId: string;
		connectionId: string;
		hostUserId: string;
		role: string;
		caps: readonly string[];
		tier: LaunchTier;
		billingUserId: string | null;
		sitePublicKey: string;
	},
	opts: { nowMs: number; secret?: string; ttlSec?: number },
): { token: string; expiresAt: number } | null {
	const key = sessionKey(opts.secret ?? process.env.GHL_SHARED_SECRET);
	if (!key) return null;
	const ttl = Math.min(Math.max(1, Math.floor(opts.ttlSec ?? HOST_SESSION_MAX_AGE_SEC)), HOST_SESSION_MAX_AGE_SEC);
	const iat = Math.floor(opts.nowMs / 1000);
	const claims: HostSessionClaims = {
		typ: "host_session",
		app: input.hostAppId,
		cid: input.connectionId,
		hu: input.hostUserId,
		role: input.role,
		caps: [...input.caps],
		tier: input.tier,
		// Free never bills anyone, whatever the caller passed.
		bill: input.tier === "free" ? null : input.billingUserId,
		kid: sitePublicKeyId(input.sitePublicKey),
		iat,
		exp: iat + ttl,
		jti: randomBytes(12).toString("base64url"),
	};
	const signedPart = `${HOST_SESSION_PREFIX}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
	return { token: `${signedPart}.${mac(key, signedPart).toString("base64url")}`, expiresAt: claims.exp * 1000 };
}

function readClaims(json: unknown): HostSessionClaims | null {
	if (!json || typeof json !== "object" || Array.isArray(json)) return null;
	const c = json as Record<string, unknown>;
	const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
	const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
	if (c.typ !== "host_session") return null;
	if (!isStr(c.app, 40) || !HOST_APP_ID.test(c.app)) return null;
	if (!isStr(c.cid, 64) || !isStr(c.hu, 128) || !HOST_USER_ID.test(c.hu) || !isStr(c.role, 64)) return null;
	if (!Array.isArray(c.caps) || c.caps.length > 64 || !c.caps.every((x) => isStr(x, 64))) return null;
	if (typeof c.tier !== "string" || !TIERS.has(c.tier as LaunchTier)) return null;
	if (!(c.bill === null || isStr(c.bill, 64))) return null;
	if (c.tier === "free" ? c.bill !== null : c.bill === null) return null;
	if (!isStr(c.kid, 64) || !isStr(c.jti, 64) || !isInt(c.iat) || !isInt(c.exp)) return null;
	if (c.exp <= c.iat || c.exp - c.iat > HOST_SESSION_MAX_AGE_SEC) return null;
	return c as unknown as HostSessionClaims;
}

/** Signature, shape and expiry only (pure). {@link verifyHostSession} also checks the site. */
export function verifyHostSessionToken(
	token: unknown,
	opts: { nowMs: number; secret?: string },
): { ok: true; claims: HostSessionClaims } | { ok: false; error: HostSessionError } {
	if (token === null || token === undefined || token === "") return { ok: false, error: "missing" };
	if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return { ok: false, error: "malformed" };
	const parts = token.split(".");
	if (parts.length !== 3 || parts[0] !== HOST_SESSION_PREFIX) return { ok: false, error: "malformed" };
	const [, body, sig] = parts;
	if (!body || !sig || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(sig)) {
		return { ok: false, error: "malformed" };
	}
	const key = sessionKey(opts.secret ?? process.env.GHL_SHARED_SECRET);
	if (!key) return { ok: false, error: "no_secret" };
	const expected = mac(key, `${HOST_SESSION_PREFIX}.${body}`);
	const given = Buffer.from(sig, "base64url");
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, error: "bad_signature" };
	let json: unknown;
	try {
		json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
	} catch {
		return { ok: false, error: "bad_claims" };
	}
	const claims = readClaims(json);
	if (!claims) return { ok: false, error: "bad_claims" };
	if (claims.exp * 1000 <= opts.nowMs) return { ok: false, error: "expired" };
	return { ok: true, claims };
}

/**
 * Whether the site still stands behind these claims right now. Mirrors
 * effectiveLaunchTier (integrations/hosts/launch.ts): a tier that no longer applies
 * ends the session rather than quietly changing who pays.
 */
async function siteStillAllows(
	store: HostStore,
	claims: HostSessionClaims,
): Promise<{ ok: true; site: HostConnection } | { ok: false; error: HostSessionError }> {
	const site = await store.getConnection(claims.cid);
	if (!site) return { ok: false, error: "unknown_site" };
	if (site.revokedAt !== null) return { ok: false, error: "site_revoked" };
	if (site.hostAppId !== claims.app) return { ok: false, error: "unknown_site" };
	if (sitePublicKeyId(site.publicKey) !== claims.kid) return { ok: false, error: "site_rekeyed" };
	if (claims.tier === "site") {
		if (site.accountMode === "own" || !site.siteBilling || !site.ownerUserId || site.ownerUserId !== claims.bill) {
			return { ok: false, error: "tier_withdrawn" };
		}
	} else if (claims.tier === "own") {
		// An unverified site never holds own-account links (integrations/hosts/link.ts).
		if (site.accountMode === "site" || site.verifiedAt === null) return { ok: false, error: "tier_withdrawn" };
		const user = await store.getHostUser(site.id, claims.hu);
		if (!user?.userId || user.userId !== claims.bill) return { ok: false, error: "tier_withdrawn" };
	}
	return { ok: true, site };
}

export interface HostSessionDeps {
	store: HostStore;
	nowMs?: number;
	secret?: string;
}

/** Full check of a token: signature, expiry, and the site's current state. */
export async function verifyHostSession(token: unknown, deps: HostSessionDeps): Promise<HostSessionResult> {
	const nowMs = deps.nowMs ?? Date.now();
	const v = verifyHostSessionToken(token, { nowMs, secret: deps.secret });
	if (!v.ok) return v;
	const live = await siteStillAllows(deps.store, v.claims);
	if (!live.ok) return live;
	const c = v.claims;
	return {
		ok: true,
		session: {
			hostAppId: c.app,
			connectionId: c.cid,
			hostUserId: c.hu,
			role: c.role,
			caps: [...c.caps],
			billingUserId: c.bill,
			tier: c.tier,
			expiresAt: c.exp * 1000,
		},
	};
}

/** The token from the dedicated header only (never a cookie, never `Authorization`). */
export function readHostSessionToken(request: { headers: Headers }): string | null {
	const raw = request.headers.get(HOST_SESSION_HEADER);
	return raw ? raw.trim() : null;
}

/**
 * For routes that opt in to WordPress site work: the session, or null.
 * Only a route that calls this accepts the credential. Default storage is
 * Supabase (loaded on demand); tests pass an in-memory store.
 */
export async function requireHostSession(
	request: { headers: Headers },
	deps: Partial<HostSessionDeps> = {},
): Promise<HostSession | null> {
	const token = readHostSessionToken(request);
	if (!token) return null;
	// Cheap rejects first so a junk header never costs a database read.
	if (!verifyHostSessionToken(token, { nowMs: deps.nowMs ?? Date.now(), secret: deps.secret }).ok) {
		return null;
	}
	const store = deps.store ?? (await import("./supabase-store")).createSupabaseHostStore();
	const res = await verifyHostSession(token, { ...deps, store });
	return res.ok ? res.session : null;
}

/** Monthly credits this host user has spent on the owner's account (injected; see the session route). */
export type HostUsageReader = (args: {
	connectionId: string;
	hostUserId: string;
	billingUserId: string;
	monthStartMs: number;
}) => Promise<number>;

/** Start of the calendar month (UTC) the allowance counts from. */
export function hostMonthStartMs(nowMs: number): number {
	const d = new Date(nowMs);
	return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export interface HostSessionSummary {
	hostAppId: string;
	connectionId: string;
	hostUserId: string;
	role: string;
	caps: string[];
	tier: LaunchTier;
	billingUserId: string | null;
	payer: "site_owner" | "linked_user" | null;
	expiresAt: number;
	/** Role's monthly allowance on the owner's account; null when no site cap applies ("own", "free"). */
	monthlyCap: number | null;
	creditsUsedThisMonth: number;
	/** monthlyCap − used, floored at 0; null when no site cap applies. */
	creditsRemaining: number | null;
}

/** What GET /api/hosts/session answers: the session's own claims and the role's remaining credit. */
export async function summarizeHostSession(
	session: HostSession,
	deps: { store: HostStore; readUsage: HostUsageReader; nowMs?: number },
): Promise<HostSessionSummary | null> {
	const site = await deps.store.getConnection(session.connectionId);
	if (!site) return null;
	let used = 0;
	if (session.tier === "site" && session.billingUserId) {
		used = await deps.readUsage({
			connectionId: session.connectionId,
			hostUserId: session.hostUserId,
			billingUserId: session.billingUserId,
			monthStartMs: hostMonthStartMs(deps.nowMs ?? Date.now()),
		});
	}
	const billing = resolveHostBillingUser(
		site,
		{ userId: session.tier === "own" ? session.billingUserId : null, role: session.role },
		{ tier: session.tier, creditsUsedThisMonth: used },
	);
	return {
		hostAppId: session.hostAppId,
		connectionId: session.connectionId,
		hostUserId: session.hostUserId,
		role: session.role,
		caps: [...session.caps],
		tier: session.tier,
		billingUserId: session.billingUserId,
		payer: billing.payer,
		expiresAt: session.expiresAt,
		monthlyCap: billing.monthlyCap,
		creditsUsedThisMonth: billing.creditsUsedThisMonth,
		creditsRemaining: billing.monthlyCap === null ? null : Math.max(0, billing.monthlyCap - billing.creditsUsedThisMonth),
	};
}

/**
 * GET /api/hosts/session, with storage, usage and time injected.
 * 200 { ...HostSessionSummary, usageSource }; 401 { error: "unauthorized" }.
 */
export async function handleHostSessionRequest(
	request: { headers: Headers },
	deps: { store: HostStore; readUsage: HostUsageReader; usageSource: string; nowMs?: number; secret?: string },
): Promise<Response> {
	const headers = { "Cache-Control": "no-store" };
	const session = await requireHostSession(request, deps);
	if (!session) return Response.json({ error: "unauthorized" }, { status: 401, headers });
	const summary = await summarizeHostSession(session, deps);
	if (!summary) return Response.json({ error: "unauthorized" }, { status: 401, headers });
	return Response.json({ ...summary, usageSource: deps.usageSource }, { headers });
}
