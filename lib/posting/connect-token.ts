/**
 * lib/posting/connect-token.ts — who a social account is being connected FOR,
 * on our shared HighLevel location, when the person connecting is not signed in.
 *
 * An account owner can send someone a link (`/connect/<token>`) to connect a
 * social account on the owner's behalf: the token is the permission. It is a
 * dedicated, purpose-tagged HMAC (its key is derived from GHL_SHARED_SECRET
 * for this purpose only), so it can never be read as a session cookie or a
 * `signState` blob, and nothing else can be read as one of these. It names the
 * owner and expires; an account id on its own (the old `/connect/<user id>`
 * links, and `forUserId` / `?for_user=`) is no longer accepted anywhere.
 *
 * Used by:
 *   /connect/[userId]                                  the page (the segment is the token)
 *   GET  /api/social-connections/oauth-proxy/:platform ?t=<token> in place of a session
 *   POST /api/social-connections                       { connectToken } in place of a session
 *
 * Also here: the check that binds a HighLevel OAuth `accountId` to the owner
 * saving it (`checkAccountIdClaim`). HighLevel's Social Planner OAuth takes no
 * state of ours and its callback page hands the `accountId` to the opener
 * window only (postMessage), so the server never sees which flow produced it.
 * The binding available is that an `accountId` belongs to whoever saved it
 * first: anyone else is refused unless that owner shared the account with them.
 *
 * Server-only (node:crypto).
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

/** HighLevel's Social Planner connects these on the shared location. */
export const SOCIAL_CONNECT_PLATFORMS = [
	"facebook",
	"instagram",
	"google",
	"youtube",
	"linkedin",
	"tiktok",
	"pinterest",
	"threads",
] as const;

export type SocialConnectPlatform = (typeof SOCIAL_CONNECT_PLATFORMS)[number];

export function isSocialConnectPlatform(value: unknown): value is SocialConnectPlatform {
	return typeof value === "string" && (SOCIAL_CONNECT_PLATFORMS as readonly string[]).includes(value);
}

/**
 * A week: the link is sent to someone (a client, an assistant) who may open it
 * days later. Every place that shows the link mints a fresh one.
 */
export const SOCIAL_CONNECT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const PREFIX = "sc1";
const PURPOSE = "social-connect";

export interface SocialConnectClaims {
	/** Always "social-connect". */
	p: typeof PURPOSE;
	/** The owner: internal user id the connected account is saved under. */
	u: string;
	/** Epoch ms after which the token is refused. */
	exp: number;
	/** Random, so two links minted in the same millisecond differ. */
	n: string;
}

function tokenKey(): Buffer | null {
	const secret = process.env.GHL_SHARED_SECRET;
	if (!secret) return null;
	// A key of its own: a signature made for anything else never verifies here.
	return createHmac("sha256", secret).update("action-editor/social-connect-token/v1").digest();
}

function sign(body: string, key: Buffer): string {
	return createHmac("sha256", key).update(`${PREFIX}.${body}`).digest("base64url");
}

/** Mint a connect token for `ownerId`. Throws when GHL_SHARED_SECRET is missing. */
export function mintSocialConnectToken(ownerId: string, opts: { ttlMs?: number; now?: number } = {}): string {
	if (!ownerId) throw new Error("mintSocialConnectToken: ownerId is required");
	const key = tokenKey();
	if (!key) throw new Error("GHL_SHARED_SECRET is required to sign social connect links");
	const now = opts.now ?? Date.now();
	const ttl = opts.ttlMs && opts.ttlMs > 0 ? Math.min(opts.ttlMs, SOCIAL_CONNECT_TOKEN_TTL_MS) : SOCIAL_CONNECT_TOKEN_TTL_MS;
	const claims: SocialConnectClaims = { p: PURPOSE, u: ownerId, exp: now + ttl, n: randomBytes(9).toString("base64url") };
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return `${PREFIX}.${body}.${sign(body, key)}`;
}

/** The owner a connect token names, or null when it is forged, edited, expired or not a connect token. */
export function readSocialConnectToken(token: string | null | undefined, now = Date.now()): { ownerId: string; exp: number } | null {
	if (!token || typeof token !== "string" || token.length > 2048) return null;
	let raw = token;
	try {
		// A path segment may arrive still percent-encoded.
		if (raw.includes("%")) raw = decodeURIComponent(raw);
	} catch {
		return null;
	}
	const parts = raw.split(".");
	if (parts.length !== 3 || parts[0] !== PREFIX) return null;
	const [, body, sig] = parts;
	if (!body || !sig) return null;
	const key = tokenKey();
	if (!key) return null;
	const got = Buffer.from(sig, "base64url");
	const want = Buffer.from(sign(body, key), "base64url");
	if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
	let claims: Partial<SocialConnectClaims>;
	try {
		claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<SocialConnectClaims>;
	} catch {
		return null;
	}
	if (!claims || claims.p !== PURPOSE || typeof claims.u !== "string" || !claims.u) return null;
	if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || now > claims.exp) return null;
	return { ownerId: claims.u, exp: claims.exp };
}

/** The shareable page for connecting accounts into `ownerId`. */
export function socialConnectUrl(ownerId: string, origin: string): string {
	return `${origin.replace(/\/+$/, "")}/connect/${encodeURIComponent(mintSocialConnectToken(ownerId))}`;
}

/**
 * Who a connect request acts for. A connect token, when one is sent, wins over
 * the session: the page it is on connects accounts for the link's owner, even
 * when the visitor happens to be signed in as someone else. Without one, the
 * session. Nothing else (an id in the body or the address) names an owner.
 */
export function resolveConnectOwner(input: {
	sessionUserId: string | null | undefined;
	connectToken?: unknown;
	now?: number;
}): { ownerId: string; via: "token" | "session" } | null {
	if (typeof input.connectToken === "string" && input.connectToken) {
		const t = readSocialConnectToken(input.connectToken, input.now);
		// A token that does not verify is refused outright, not quietly swapped for the session.
		return t ? { ownerId: t.ownerId, via: "token" } : null;
	}
	return input.sessionUserId ? { ownerId: input.sessionUserId, via: "session" } : null;
}

export type AccountIdClaim = { ok: true } | { ok: false; reason: "claimed"; error: string };

/**
 * Whether `ownerId` may save HighLevel OAuth account `accountId` from the shared
 * location. Refused when the id is already saved under another person who has
 * not shared it with `ownerId`: the client is the only one who learns an
 * accountId (HighLevel's popup tells the opener page), so a second person
 * holding it got it from somewhere other than their own OAuth.
 */
export async function checkAccountIdClaim(
	supabase: Pick<SupabaseClient, "from">,
	input: { ownerId: string; accountId: string },
): Promise<AccountIdClaim> {
	// Not narrowed to the shared location: older rows have no ghl_location_id,
	// and HighLevel's ids do not repeat across locations.
	const { data: rows, error } = await supabase
		.from("user_social_connections")
		.select("id, user_id")
		.eq("ghl_account_id", input.accountId);
	if (error) throw new Error(error.message);
	const others = ((rows ?? []) as Array<{ id: string; user_id: string }>).filter((r) => r.user_id !== input.ownerId);
	if (others.length === 0) return { ok: true };
	const { data: shares, error: shareErr } = await supabase
		.from("social_connection_shares")
		.select("connection_id")
		.eq("user_id", input.ownerId)
		.in(
			"connection_id",
			others.map((r) => r.id),
		);
	if (shareErr) throw new Error(shareErr.message);
	const sharedIds = new Set(((shares ?? []) as Array<{ connection_id: string }>).map((s) => s.connection_id));
	// Every other person holding this account has to have shared it.
	const holders = new Set(others.map((r) => r.user_id));
	for (const holder of holders) {
		if (!others.some((r) => r.user_id === holder && sharedIds.has(r.id))) {
			return { ok: false, reason: "claimed", error: "This account is already connected to another workspace." };
		}
	}
	return { ok: true };
}
