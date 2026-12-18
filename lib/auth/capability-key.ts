/**
 * Signing keys for capability links: upload links (lib/upload/auth.ts), recorder links
 * (lib/recorder/auth.ts) and OBS player links (lib/livestream/obs-player-auth.ts).
 *
 * Each link token is `base64url(json).base64url(hmac)`, the same format as `signState`
 * (lib/ghl/sso.ts), which also signs the `ae_session` cookie. The secret is
 * `WORKER_TOKEN_SECRET`, or `GHL_SHARED_SECRET` when that is unset, and the tokens used to be
 * signed with the secret itself: with the fallback, a link handed to someone else was also a
 * valid session cookie for its owner. Each kind of token is now signed with its own key,
 * HMAC-SHA256(secret, "ae:<kind>-token:v1"), so no token MAC is ever a session MAC (or
 * another kind's), whichever secret is configured.
 *
 * Server only. node:crypto `createHmac` runs on Node and on Cloudflare Workers (nodejs_compat).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type CapabilityTokenKind = "upload" | "recorder" | "obs-player";

/**
 * Tokens signed with the secret itself (before per-kind keys) are still accepted by their
 * own verifier until this date, so links already handed out keep working: upload links live
 * up to 24 h, recorder links 2 h, OBS links up to 7 days. They are never a session any more
 * (`readSessionCookie` refuses anything without the session mark). Delete this constant and
 * the legacy branch of `capabilitySignatureValid` after 2026-12-16.
 */
export const LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS = Date.parse("2026-12-16T00:00:00Z");

function configured(value: string | undefined): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}

/**
 * The secret capability tokens are keyed from: `WORKER_TOKEN_SECRET`, else `GHL_SHARED_SECRET`.
 * An empty (or blank) value counts as unset, for both.
 */
export function capabilitySecret(env: NodeJS.ProcessEnv = process.env): string | null {
	return configured(env.WORKER_TOKEN_SECRET) ?? configured(env.GHL_SHARED_SECRET);
}

export function capabilityKey(kind: CapabilityTokenKind, secret: string): Buffer {
	return createHmac("sha256", secret).update(`ae:${kind}-token:v1`).digest();
}

/** The MAC of a token body. Throws when no secret is configured. */
export function signCapabilityBody(kind: CapabilityTokenKind, body: string): string {
	const secret = capabilitySecret();
	if (!secret) {
		throw new Error(`WORKER_TOKEN_SECRET (or GHL_SHARED_SECRET) is required to sign/verify ${kind} tokens`);
	}
	return createHmac("sha256", capabilityKey(kind, secret)).update(body).digest("base64url");
}

function same(a: string, b: string): boolean {
	const x = Buffer.from(a, "base64url");
	const y = Buffer.from(b, "base64url");
	if (x.length !== y.length || x.length === 0) return false;
	try {
		return timingSafeEqual(x, y);
	} catch {
		return false;
	}
}

/**
 * Whether `sig` is this kind's MAC of `body`: under the per-kind key, or, until
 * `LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS`, under the secret itself.
 */
export function capabilitySignatureValid(
	kind: CapabilityTokenKind,
	body: string,
	sig: string,
	now: number = Date.now(),
): boolean {
	const secret = capabilitySecret();
	if (!secret || !body || !sig) return false;
	if (same(sig, createHmac("sha256", capabilityKey(kind, secret)).update(body).digest("base64url"))) return true;
	if (now >= LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS) return false;
	return same(sig, createHmac("sha256", secret).update(body).digest("base64url"));
}
