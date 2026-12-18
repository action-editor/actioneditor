/**
 * lib/recorder/auth.ts — Auth for the standalone /recorder page when it opens
 * as a top-level tab (e.g. an iOS WKWebView escapes window.open into Safari).
 *
 * In that context the embedded-iframe identity is gone: the `ae_session` cookie lives in the iframe's partitioned
 * jar, not the first-party jar Safari uses. So the recorder can't authenticate
 * its uploads.
 *
 * Mirroring the SaladCloud worker pattern (lib/mcp/worker-auth.ts), the editor
 * (which IS authenticated) mints a short-lived, HMAC-signed recorder token and
 * passes it in the /recorder/authorize URL. That route verifies the token
 * server-side and only then sets a fresh, first-party `ae_session` cookie for
 * the token's user before redirecting into /recorder. The signed cookie is
 * HttpOnly and can't be forged client-side; this token is the single controlled
 * way the recorder assumes an identity.
 *
 * The token carries a `purpose: "recorder"` claim so it can't be replayed
 * against other authorize routes, and vice versa.
 *
 * Secret: `WORKER_TOKEN_SECRET`, else `GHL_SHARED_SECRET`. Tokens are signed with
 * a key derived for recorder links only (lib/auth/capability-key.ts), so a link
 * is never itself a session cookie, even when the secret is the session's.
 */

import { capabilitySecret, capabilitySignatureValid, signCapabilityBody } from "@/lib/auth/capability-key";

export interface RecorderTokenClaims {
	/** Internal user id the recorder should act as (matches ae_session). */
	userId: string;
	/** Project the recording should be persisted into (as a project media asset). */
	projectId?: string | null;
	/** Folder within the project media library to drop the recording into. */
	folderId?: string | null;
	/**
	 * Pipeline the finished recording should be selected as a source for. Signed
	 * rather than passed in the URL: the completion call trusts this, and a
	 * query param would let anyone holding the link write into any pipeline.
	 */
	pipelineId?: string | null;
	/**
	 * Recording a voice-clone reference. The page constrains itself to the mic and
	 * enforces a minimum take, because a 3-second sample doesn't fail at record
	 * time — it fails later, inside the clone.
	 */
	voiceClone?: boolean;
	/** The link was made from a worker box's session: the session it opens stays a box's. */
	fromBox?: boolean;
	/** Fixed marker so recorder tokens only work on the recorder authorize route. */
	purpose: "recorder";
	/** Epoch ms after which the token is invalid. */
	exp: number;
}

/**
 * Lifetime covers a full recording session. The token both authorizes the
 * initial /recorder/authorize hop AND acts as a cookie-independent auth
 * fallback for the recorder's uploads (iOS webviews escape into Safari, where the
 * ae_session cookie can fail to persist across the pop-out). A recording can
 * take many minutes, so this must outlive a short "consumed on open" window.
 */
export const RECORDER_TOKEN_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** True when a signing secret is configured (so callers can no-op cleanly). */
export function isRecorderAuthConfigured(): boolean {
	return capabilitySecret() !== null;
}

/** Mint an HMAC-signed recorder token. Format: base64url(json).base64url(hmac). */
export function mintRecorderToken(
	claims: Omit<RecorderTokenClaims, "exp" | "purpose"> & { ttlMs?: number },
): string {
	const { ttlMs, ...rest } = claims;
	const payload: RecorderTokenClaims = {
		...rest,
		purpose: "recorder",
		exp: Date.now() + (ttlMs ?? RECORDER_TOKEN_MAX_AGE_MS),
	};
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${body}.${signCapabilityBody("recorder", body)}`;
}

/** Verify a recorder token; return its claims or null if invalid/expired. */
export function verifyRecorderToken(
	token: string | null | undefined,
): RecorderTokenClaims | null {
	if (!token) return null;
	if (!isRecorderAuthConfigured()) return null;
	const [body, sig] = token.split(".");
	if (!body || !sig) return null;
	if (!capabilitySignatureValid("recorder", body, sig)) return null;
	let claims: RecorderTokenClaims;
	try {
		claims = JSON.parse(Buffer.from(body, "base64url").toString()) as RecorderTokenClaims;
	} catch {
		return null;
	}
	if (!claims.userId) return null;
	if (claims.purpose !== "recorder") return null;
	if (!claims.exp || Date.now() > claims.exp) return null;
	return claims;
}
