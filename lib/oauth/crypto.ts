/**
 * Small crypto helpers for the authorization server: random opaque tokens,
 * their SHA-256 hashes (the only form stored), constant-time comparison and
 * the PKCE S256 check.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Prefixes make a leaked value recognisable and let the bearer check route it. */
export const ACCESS_TOKEN_PREFIX = "ae_at_";
export const REFRESH_TOKEN_PREFIX = "ae_rt_";
export const AUTH_CODE_PREFIX = "ae_ac_";
export const CLIENT_ID_PREFIX = "ae_client_";

export function randomToken(prefix: string, bytes = 32): string {
	return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

/** SHA-256 (hex) of a token. Tokens and codes are stored only in this form. */
export function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Constant-time string equality (length is not secret here). */
export function safeEqual(a: string, b: string): boolean {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	if (ab.length !== bb.length) return false;
	return timingSafeEqual(ab, bb);
}

/** RFC 7636 code_verifier: 43–128 chars of [A-Z a-z 0-9 - . _ ~]. */
export function isValidCodeVerifier(v: string): boolean {
	return /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
}

/** RFC 7636 S256 code_challenge: base64url SHA-256, 43 chars. */
export function isValidCodeChallenge(c: string): boolean {
	return /^[A-Za-z0-9_-]{43}$/.test(c);
}

export function s256Challenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

/** Whether `verifier` hashes to `challenge` (S256 only), compared in constant time. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
	if (!isValidCodeVerifier(verifier) || !isValidCodeChallenge(challenge)) return false;
	return safeEqual(s256Challenge(verifier), challenge);
}
