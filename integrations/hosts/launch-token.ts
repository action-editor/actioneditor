/**
 * Host launch tokens: how a connected host tells Action Editor which of its
 * users is opening the editor, and at what tier. Used by "site_key" host apps
 * (integrations/hosts/apps.ts); the wire format is in docs/hosts/PROTOCOL.md.
 *
 * The host holds an Ed25519 key pair (libsodium is in WordPress core; any
 * server can make one). Only the public key is sent to Action Editor when the
 * host connects (POST /api/hosts/connections), so nothing stored on our side
 * can forge a login.
 *
 * Format (compact, two dot-separated base64url segments, no padding):
 *
 *     base64url(JSON payload) "." base64url(Ed25519 signature)
 *
 * The signature is over the ASCII bytes of the first segment as sent (not the
 * decoded JSON), so no JSON canonicalisation is needed on either side.
 *
 * Payload:
 *     app   string   the host app id, e.g. "wordpress" (integrations/hosts/apps.ts)
 *     iss   string   connection id returned by POST /api/hosts/connections
 *     url   string   the host's address, e.g. WordPress untrailingslashit( home_url() );
 *           required. Must normalise (the app's normalizeExternalId) to the
 *           external id the connection was made with, so a copy of the site's
 *           database on another address (staging, a clone) cannot sign as the original.
 *     sub   string   the host's id for the user, 1–128 printable ASCII characters
 *           (WordPress: the user id in decimal); "0" for a visitor who is not logged in
 *     role  string   the user's primary role on the host, e.g. "editor"
 *     caps  string[] the plugin's capabilities the user has, e.g. ["actioneditor_use"]
 *     tier  "free" | "site" | "own"
 *     aud   string   the editor origin, e.g. "https://www.actioneditor.com"
 *     iat   number   issued at, Unix seconds
 *     exp   number   expiry, Unix seconds; at most 300 s after iat
 *     jti   string   16–128 chars of [A-Za-z0-9_-], unique per token (single use)
 *     purpose "launch" | "link", optional; absent means "launch". A token is
 *           accepted only for its own purpose: a launch token cannot link an
 *           account and a link token (integrations/hosts/link.ts) cannot launch.
 *
 * PHP signing snippet for the plugin (PHP 7.4+, ext/sodium as bundled with WordPress):
 *
 *     // Once, when connecting: make and keep the key pair; send the public key.
 *     $pair   = sodium_crypto_sign_keypair();
 *     $secret = sodium_crypto_sign_secretkey( $pair );   // 64 bytes, keep private (autoload = false)
 *     $public = sodium_crypto_sign_publickey( $pair );   // 32 bytes
 *     update_option( 'actioneditor_site_secret_key', base64_encode( $secret ), false );
 *     $public_b64 = base64_encode( $public );           // POST as "public_key"
 *
 *     function actioneditor_b64url( $bytes ) {
 *         return rtrim( strtr( base64_encode( $bytes ), '+/', '-_' ), '=' );
 *     }
 *
 *     function actioneditor_launch_token( $connection_id, WP_User $user = null, $tier = 'free', $aud = 'https://www.actioneditor.com' ) {
 *         $now     = time();
 *         $payload = array(
 *             'app'  => 'wordpress',
 *             'iss'  => $connection_id,
 *             'url'  => untrailingslashit( home_url() ),
 *             'sub'  => $user ? (string) $user->ID : '0',
 *             'role' => $user && $user->roles ? (string) reset( $user->roles ) : 'visitor',
 *             'caps' => $user ? array_values( array_filter(
 *                 array( 'actioneditor_use', 'actioneditor_use_cloud', 'actioneditor_upload' ),
 *                 array( $user, 'has_cap' )
 *             ) ) : array(),
 *             'tier' => $tier,
 *             'aud'  => $aud,
 *             'iat'  => $now,
 *             'exp'  => $now + 120,
 *             'jti'  => actioneditor_b64url( random_bytes( 18 ) ),
 *         );
 *         $body   = actioneditor_b64url( wp_json_encode( $payload ) );
 *         $secret = base64_decode( get_option( 'actioneditor_site_secret_key' ) );
 *         $sig    = sodium_crypto_sign_detached( $body, $secret );
 *         sodium_memzero( $secret );
 *         return $body . '.' . actioneditor_b64url( $sig );
 *     }
 *
 * Verification here is split in two: {@link decodeLaunchTokenUnverified}
 * reads `iss` so the caller can look up the site's public key, then
 * {@link verifyLaunchToken} (pure, no I/O) checks the signature and claims.
 * Single use (jti) and the site's revocation are checked by the caller
 * (integrations/hosts/launch.ts) against the store.
 */

import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { getHostApp, HOST_APP_ID } from "./apps";

/** A host's id for a user: 1–128 printable ASCII characters, no spaces. */
export const HOST_USER_ID = /^[\x21-\x7e]{1,128}$/;

export type LaunchTier = "free" | "site" | "own";

/** What a site-signed token is for; a token without `purpose` is a launch token. */
export type SiteTokenPurpose = "launch" | "link";
const PURPOSES = new Set<SiteTokenPurpose>(["launch", "link"]);

export interface LaunchTokenPayload {
	/** The host app id (integrations/hosts/apps.ts). */
	app: string;
	iss: string;
	/** The site's home URL as the site sees it; checked against the connected URL. */
	url: string;
	sub: string;
	role: string;
	caps: string[];
	tier: LaunchTier;
	aud: string;
	iat: number;
	exp: number;
	jti: string;
	purpose?: SiteTokenPurpose;
}

export type LaunchTokenError =
	| "malformed"
	| "bad_signature"
	| "bad_public_key"
	| "wrong_audience"
	| "expired"
	| "not_yet_valid"
	| "lifetime_too_long"
	| "bad_claims"
	| "wrong_purpose"
	| "wrong_site_url"
	| "wrong_app";

export type LaunchTokenResult = { ok: true; payload: LaunchTokenPayload } | { ok: false; error: LaunchTokenError };

/** Longest a token may live (exp − iat). */
export const LAUNCH_TOKEN_MAX_LIFETIME_SEC = 300;
/** Clock difference tolerated between the site and us. */
export const LAUNCH_TOKEN_CLOCK_SKEW_SEC = 60;
const MAX_TOKEN_LENGTH = 4096;

const B64URL = /^[A-Za-z0-9_-]+$/;
const TIERS = new Set<LaunchTier>(["free", "site", "own"]);

function decodeSegments(token: unknown): { body: string; sig: Buffer; json: unknown } | null {
	if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null;
	const parts = token.split(".");
	if (parts.length !== 2) return null;
	const [body, sigPart] = parts;
	if (!body || !sigPart || !B64URL.test(body) || !B64URL.test(sigPart)) return null;
	try {
		const json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
		return { body, sig: Buffer.from(sigPart, "base64url"), json };
	} catch {
		return null;
	}
}

function readPayload(json: unknown): LaunchTokenPayload | null {
	if (!json || typeof json !== "object" || Array.isArray(json)) return null;
	const p = json as Record<string, unknown>;
	const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
	const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
	if (!isStr(p.app, 40) || !HOST_APP_ID.test(p.app)) return null;
	if (!isStr(p.iss, 64)) return null;
	if (!isStr(p.url, 500)) return null;
	if (!isStr(p.sub, 128) || !HOST_USER_ID.test(p.sub)) return null;
	if (!isStr(p.role, 64)) return null;
	if (!Array.isArray(p.caps) || p.caps.length > 64 || !p.caps.every((c) => isStr(c, 64))) return null;
	if (typeof p.tier !== "string" || !TIERS.has(p.tier as LaunchTier)) return null;
	if (!isStr(p.aud, 200)) return null;
	if (!isInt(p.iat) || !isInt(p.exp)) return null;
	if (!isStr(p.jti, 128) || !/^[A-Za-z0-9_-]{16,128}$/.test(p.jti)) return null;
	if (p.purpose !== undefined && !PURPOSES.has(p.purpose as SiteTokenPurpose)) return null;
	return {
		app: p.app,
		iss: p.iss,
		url: p.url,
		sub: p.sub,
		role: p.role,
		caps: p.caps as string[],
		tier: p.tier as LaunchTier,
		aud: p.aud,
		iat: p.iat,
		exp: p.exp,
		jti: p.jti,
		...(p.purpose !== undefined ? { purpose: p.purpose as SiteTokenPurpose } : {}),
	};
}

/** The payload without checking anything but its shape: only for finding the connection (`iss`). */
export function decodeLaunchTokenUnverified(token: unknown): LaunchTokenPayload | null {
	const seg = decodeSegments(token);
	return seg ? readPayload(seg.json) : null;
}

/** A Node public key from the site's raw 32-byte Ed25519 key, base64 (standard or url-safe). */
export function ed25519PublicKeyFromBase64(publicKeyB64: string): KeyObject | null {
	if (typeof publicKeyB64 !== "string") return null;
	const raw = Buffer.from(publicKeyB64.replace(/-/g, "+").replace(/_/g, "/"), "base64");
	if (raw.length !== 32) return null;
	try {
		return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
	} catch {
		return null;
	}
}

/** Whether a string is a usable Ed25519 public key (raw 32 bytes, base64). */
export function isEd25519PublicKey(publicKeyB64: unknown): boolean {
	return typeof publicKeyB64 === "string" && publicKeyB64.length <= 64 && ed25519PublicKeyFromBase64(publicKeyB64) !== null;
}

/**
 * Check a launch token's signature against the connection's public key and its
 * app, audience, address and time claims. Pure: `nowSec` is passed in.
 * `purpose` (default "launch") is the use the caller accepts the token for;
 * `hostAppId` and `externalId` are the connection's (externalId normalised).
 */
export function verifyLaunchToken(
	token: unknown,
	opts: {
		publicKey: string;
		audience: string | readonly string[];
		hostAppId: string;
		externalId: string;
		nowSec: number;
		purpose?: SiteTokenPurpose;
	},
): LaunchTokenResult {
	const seg = decodeSegments(token);
	if (!seg) return { ok: false, error: "malformed" };
	const key = ed25519PublicKeyFromBase64(opts.publicKey);
	if (!key) return { ok: false, error: "bad_public_key" };
	if (seg.sig.length !== 64) return { ok: false, error: "bad_signature" };
	let good = false;
	try {
		good = cryptoVerify(null, Buffer.from(seg.body, "ascii"), key, seg.sig);
	} catch {
		good = false;
	}
	if (!good) return { ok: false, error: "bad_signature" };
	const payload = readPayload(seg.json);
	if (!payload) return { ok: false, error: "bad_claims" };
	if ((payload.purpose ?? "launch") !== (opts.purpose ?? "launch")) return { ok: false, error: "wrong_purpose" };
	const audiences = typeof opts.audience === "string" ? [opts.audience] : opts.audience;
	if (!audiences.includes(payload.aud)) return { ok: false, error: "wrong_audience" };
	if (payload.app !== opts.hostAppId) return { ok: false, error: "wrong_app" };
	const app = getHostApp(payload.app);
	if (!app || app.normalizeExternalId(payload.url) !== opts.externalId) return { ok: false, error: "wrong_site_url" };
	if (payload.exp <= payload.iat) return { ok: false, error: "bad_claims" };
	if (payload.exp - payload.iat > LAUNCH_TOKEN_MAX_LIFETIME_SEC) return { ok: false, error: "lifetime_too_long" };
	if (payload.iat > opts.nowSec + LAUNCH_TOKEN_CLOCK_SKEW_SEC) return { ok: false, error: "not_yet_valid" };
	if (payload.exp + LAUNCH_TOKEN_CLOCK_SKEW_SEC <= opts.nowSec) return { ok: false, error: "expired" };
	return { ok: true, payload };
}
