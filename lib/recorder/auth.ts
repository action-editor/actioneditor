/**
 * lib/recorder/auth.ts: the signed token behind a recorder link.
 *
 * The standalone /recorder page can open where the editor's `ae_session` cookie is not: the
 * editor runs in HighLevel's frame, whose cookies the browser keeps apart, an iOS webview sends
 * the window to Safari, and an `account_record_link` opens in whatever browser the person has.
 * So the signed-in editor (POST /api/recorder/token) or that tool mints a token, HMAC-signed
 * and good for two hours, and the link carries it.
 *
 * The token is a credential of its own, never a sign-in. /recorder/authorize checks it and
 * hands it to the page, the page sends it in a header, and only the routes the recorder needs
 * read that header (lib/recorder/request-user.ts). Nothing turns it into a session cookie.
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
	/** Fixed marker so recorder tokens only work on the recorder authorize route. */
	purpose: "recorder";
	/** Epoch ms after which the token is invalid. */
	exp: number;
}

/**
 * Lifetime covers a full recording session. The token opens the page AND is the
 * page's only credential for saving the take, which can be many minutes long, so
 * this must outlive a short "consumed on open" window.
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

/**
 * The claims of a token this site signed, also once it is past its end (`exp`): whose link it
 * was. Not a check that lets anybody in; that is {@link verifyRecorderToken}.
 */
export function readRecorderToken(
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
	if (!claims.userId || !claims.exp) return null;
	if (claims.purpose !== "recorder") return null;
	return claims;
}

/** Verify a recorder token; return its claims or null if invalid/expired. */
export function verifyRecorderToken(
	token: string | null | undefined,
): RecorderTokenClaims | null {
	const claims = readRecorderToken(token);
	return claims && Date.now() <= claims.exp ? claims : null;
}
