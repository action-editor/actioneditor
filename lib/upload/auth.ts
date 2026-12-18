/**
 * lib/upload/auth.ts — Signed tokens for hosted upload links.
 *
 * An MCP caller (a chat client that cannot move file bytes itself) asks for a
 * link its user can open in any browser to upload footage into their account,
 * optionally attached to a pipeline's sources. The link carries an HMAC-signed
 * token instead of requiring a sign-in. Unlike
 * lib/recorder/auth.ts, `/upload/authorize` sets no `ae_session` cookie: the
 * page's calls carry the token, and a cookie would sign in whoever opened a
 * forwarded link as its owner.
 *
 * Unlike the recorder token, an upload token is a *budget*, not just an
 * identity. A URL like this can be forwarded into a group chat, so what it
 * authorizes has to be bounded up front:
 *
 *   - `maxFiles` / `maxTotalBytes` ride inside the signed payload, so the page
 *     cannot raise them, and are enforced server-side on every reserved part
 *     (see lib/upload/link-ledger.ts) rather than trusted from the client.
 *   - `jti` identifies the link in the ledger, which is what makes the byte
 *     accounting and single-session binding possible — the first browser to use
 *     the link owns it, and a second one is refused.
 *   - the TTL is short by comparison (hours, not days).
 *
 * `account_connect_link` stays unsigned by design (it only exposes an OAuth
 * connect page, and the user must authenticate with the platform anyway). Upload
 * and recorder links must not copy that pattern.
 *
 * There is deliberately no storage-quota check at mint time: account storage caps
 * are being retired now that uploads go straight to HighLevel, so the per-link
 * caps below are the bound that actually holds.
 */

import { randomUUID } from "node:crypto";
import { capabilitySecret, capabilitySignatureValid, signCapabilityBody } from "@/lib/auth/capability-key";

export interface UploadTokenClaims {
	/** Internal user id the upload should act as (matches ae_session). */
	userId: string;
	/** Ledger key: identifies this link for byte accounting + session binding. */
	jti: string;
	/** Pipeline whose sources the uploads should be attached to on completion. */
	pipelineId?: string | null;
	/** Project media library to also register the upload in. */
	projectId?: string | null;
	/** Folder within that library. */
	folderId?: string | null;
	/** Hard cap on how many files this link may add. */
	maxFiles: number;
	/** Hard cap on the total bytes this link may add, across all files/parts. */
	maxTotalBytes: number;
	/** Fixed marker so upload tokens only work on the upload authorize route. */
	purpose: "upload";
	/** Epoch ms after which the token is invalid. */
	exp: number;
}

/**
 * Long enough to find the file, upload it over a home connection, and retry
 * once; short enough that a link pasted somewhere public goes stale on its own.
 */
export const UPLOAD_TOKEN_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Caps applied when the caller doesn't ask for specific ones. */
export const DEFAULT_MAX_FILES = 10;
export const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

/**
 * Ceilings on what a caller may request. A single link is a convenience for one
 * batch of footage, not a general write endpoint into the account.
 */
export const MAX_FILES_LIMIT = 100;
export const MAX_TOTAL_BYTES_LIMIT = 200 * 1024 * 1024 * 1024; // 200 GiB
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * True when a signing secret is configured (so callers can no-op cleanly):
 * `WORKER_TOKEN_SECRET`, else `GHL_SHARED_SECRET`. Tokens are signed with a key
 * derived for upload links only (lib/auth/capability-key.ts), so a link is never
 * a session cookie even when the secret is the session's.
 */
export function isUploadAuthConfigured(): boolean {
	return capabilitySecret() !== null;
}

function clampInt(
	value: number | undefined,
	fallback: number,
	max: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return fallback;
	}
	return Math.min(Math.floor(value), max);
}

export interface MintUploadTokenInput {
	userId: string;
	pipelineId?: string | null;
	projectId?: string | null;
	folderId?: string | null;
	maxFiles?: number;
	maxTotalBytes?: number;
	ttlMs?: number;
}

/**
 * Mint an HMAC-signed upload token. Format: base64url(json).base64url(hmac).
 * Requested caps are clamped, so an over-eager caller gets a bounded link rather
 * than an error. Returns the claims too — the ledger row is created from them.
 */
export function mintUploadToken(input: MintUploadTokenInput): {
	token: string;
	claims: UploadTokenClaims;
} {
	const claims: UploadTokenClaims = {
		userId: input.userId,
		jti: randomUUID(),
		pipelineId: input.pipelineId ?? null,
		projectId: input.projectId ?? null,
		folderId: input.folderId ?? null,
		maxFiles: clampInt(input.maxFiles, DEFAULT_MAX_FILES, MAX_FILES_LIMIT),
		maxTotalBytes: clampInt(
			input.maxTotalBytes,
			DEFAULT_MAX_TOTAL_BYTES,
			MAX_TOTAL_BYTES_LIMIT,
		),
		purpose: "upload",
		exp:
			Date.now() + clampInt(input.ttlMs, UPLOAD_TOKEN_MAX_AGE_MS, MAX_TTL_MS),
	};
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return { token: `${body}.${signCapabilityBody("upload", body)}`, claims };
}

/**
 * Verify an upload token; return its claims or null if invalid/expired.
 *
 * Signature + expiry only. Whether the *budget* is still available is a ledger
 * question (the caps here are the ceiling, not the remaining balance), so every
 * byte-moving route must also go through lib/upload/link-ledger.ts.
 */
export function verifyUploadToken(
	token: string | null | undefined,
): UploadTokenClaims | null {
	if (!token) return null;
	if (!isUploadAuthConfigured()) return null;
	const [body, sig] = token.split(".");
	if (!body || !sig) return null;
	if (!capabilitySignatureValid("upload", body, sig)) return null;
	let claims: UploadTokenClaims;
	try {
		claims = JSON.parse(
			Buffer.from(body, "base64url").toString(),
		) as UploadTokenClaims;
	} catch {
		return null;
	}
	if (!claims.userId || !claims.jti) return null;
	if (claims.purpose !== "upload") return null;
	if (!claims.exp || Date.now() > claims.exp) return null;
	// A payload missing its caps is not a link we can bound — refuse it rather
	// than substituting defaults for something that was signed without them.
	if (
		typeof claims.maxFiles !== "number" ||
		typeof claims.maxTotalBytes !== "number" ||
		claims.maxFiles <= 0 ||
		claims.maxTotalBytes <= 0
	) {
		return null;
	}
	return claims;
}
