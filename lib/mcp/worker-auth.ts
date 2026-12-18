/**
 * lib/mcp/worker-auth.ts — Auth for the headless-browser worker.
 *
 * The container runs the real app in headless Chrome as a "server-hosted tab".
 * It authenticates via a short-lived HMAC-signed worker token presented to
 * `/worker/authorize`, which sets `ae_session` for the target user.
 *
 * The token is minted **only by trusted server code** (`mintWorkerToken`).
 * Rented P2P hosts never receive `WORKER_TOKEN_SECRET` or `GHL_SHARED_SECRET`.
 * Pending jobs carry a pre-minted `authorizeUrl`; the container cannot mint.
 *
 * Dedicated `WORKER_TOKEN_SECRET` only — no fallback to `GHL_SHARED_SECRET`.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Claims carried by a worker token. */
export interface WorkerTokenClaims {
	/** Internal user id the worker should act as (matches ae_session). */
	userId: string;
	/** Optional pipeline whose Generate tab to mount (enables generate_* tools). */
	pipelineId?: string | null;
	/**
	 * Editor session this page should hold. Present when the box is opening a page
	 * *for one template* rather than a general worker surface: the page then runs
	 * as a session realm and only claims that session's jobs.
	 */
	sessionId?: string | null;
	/** Template to load into that session's page. */
	templateId?: string | null;
	/**
	 * The machine the authorize URL was minted for. `/worker/authorize` checks
	 * that machine may still serve `userId` (lib/fleet/machine-owner.ts).
	 */
	instanceId?: string | null;
	/**
	 * What the token is for. Every token the app mints says
	 * {@link WORKER_AUTHORIZE_PURPOSE}; other links signed with the same secret
	 * (artifact uploads, and the recorder, upload and OBS links signed with it
	 * before their own keys) say something else or nothing, and are refused.
	 */
	purpose?: typeof WORKER_AUTHORIZE_PURPOSE;
	/** Epoch ms after which the token is invalid. */
	exp: number;
}

/** The `purpose` of a token that may sign a box's page in (`/worker/authorize`). */
export const WORKER_AUTHORIZE_PURPOSE = "worker-authorize";

/**
 * Until this time a token with no `purpose` is still accepted, as every
 * worker token was before the claim. Tokens the app mints live
 * {@link WORKER_TOKEN_MAX_AGE_MS} (10 minutes) and boxes do not keep authorize
 * URLs, so this only covers tokens a trusted local script mints itself with
 * the secret (workers/ai-image-video/src/worker-token.mjs, which ships in the
 * runtime pack and has no purpose yet). Delete it and the branch that reads it
 * after 2026-12-15.
 */
export const PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS = Date.parse("2026-12-15T00:00:00Z");

/** Default worker-token lifetime: short-lived; the app re-mints as needed. */
export const WORKER_TOKEN_MAX_AGE_MS = 10 * 60 * 1000;

function workerSecret(): string {
	const secret = process.env.WORKER_TOKEN_SECRET;
	if (!secret) {
		throw new Error("WORKER_TOKEN_SECRET is required to sign/verify worker tokens");
	}
	return secret;
}

/** True when a dedicated worker secret is configured. */
export function isWorkerAuthConfigured(): boolean {
	return Boolean(process.env.WORKER_TOKEN_SECRET);
}

/**
 * Mint an HMAC-signed worker token. Format: base64url(json).base64url(hmac).
 * Only server code with WORKER_TOKEN_SECRET can produce a valid token.
 */
export function mintWorkerToken(
	claims: Omit<WorkerTokenClaims, "exp" | "purpose"> & { ttlMs?: number },
): string {
	const { ttlMs, ...rest } = claims;
	const payload: WorkerTokenClaims = {
		...rest,
		purpose: WORKER_AUTHORIZE_PURPOSE,
		exp: Date.now() + (ttlMs ?? WORKER_TOKEN_MAX_AGE_MS),
	};
	const json = JSON.stringify(payload);
	const body = Buffer.from(json).toString("base64url");
	const sig = createHmac("sha256", workerSecret()).update(body).digest("base64url");
	return `${body}.${sig}`;
}

/**
 * Verify a worker token and return its claims, or null if the signature is
 * invalid / the token is malformed / expired, or it is not a worker
 * authorize token: its `purpose` must be {@link WORKER_AUTHORIZE_PURPOSE}
 * (no purpose at all only until {@link PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS}),
 * and a blob marked as something else (a session cookie's `k`) never passes.
 */
export function verifyWorkerToken(
	token: string | null | undefined,
	now: number = Date.now(),
): WorkerTokenClaims | null {
	if (!token) return null;
	if (!isWorkerAuthConfigured()) return null;
	const [body, sig] = token.split(".");
	if (!body || !sig) return null;
	const expected = createHmac("sha256", workerSecret()).update(body).digest("base64url");
	const sigBuf = Buffer.from(sig, "base64url");
	const expectedBuf = Buffer.from(expected, "base64url");
	if (sigBuf.length !== expectedBuf.length) return null;
	try {
		if (!timingSafeEqual(sigBuf, expectedBuf)) return null;
	} catch {
		return null;
	}
	let claims: WorkerTokenClaims;
	try {
		claims = JSON.parse(Buffer.from(body, "base64url").toString()) as WorkerTokenClaims;
	} catch {
		return null;
	}
	if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
	if (typeof claims.userId !== "string" || !claims.userId) return null;
	if (typeof claims.exp !== "number" || !claims.exp || now > claims.exp) return null;
	const raw = claims as unknown as Record<string, unknown>;
	if (raw.k !== undefined) return null;
	if (raw.purpose === undefined) {
		if (now >= PURPOSELESS_WORKER_TOKENS_ACCEPTED_UNTIL_MS) return null;
	} else if (raw.purpose !== WORKER_AUTHORIZE_PURPOSE) {
		return null;
	}
	if (raw.instanceId != null && typeof raw.instanceId !== "string") return null;
	return claims;
}
