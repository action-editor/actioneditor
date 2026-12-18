/**
 * worker-token.mjs — Mint worker tokens the app's /worker/authorize accepts.
 *
 * MUST stay byte-compatible with lib/mcp/worker-auth.ts (`verifyWorkerToken`):
 *   token = base64url(JSON.stringify(claims)) + "." + base64url(HMAC-SHA256(body))
 * keyed on WORKER_TOKEN_SECRET only (no GHL_SHARED_SECRET fallback). Trusted
 * local scripts (prewarm/spike) may set the secret; rented P2P hosts must not.
 * Serving traffic uses an app-minted authorizeUrl from /api/worker/pending.
 */

import { createHmac } from "node:crypto";
import { config } from "./config.mjs";

const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * The `purpose` lib/mcp/worker-auth.ts requires (WORKER_AUTHORIZE_PURPOSE):
 * the app refuses a token without it from 2026-12-15. A server from before
 * the claim reads only the fields it knows, so the extra claims are ignored there.
 */
export const WORKER_AUTHORIZE_PURPOSE = "worker-authorize";

/**
 * The machine id, only when the environment names it (WORKER_INSTANCE_ID, as a
 * rented box or own machine has): /worker/authorize then checks this machine
 * may serve the user, as it does for the app's own links. A generated
 * hostname id is left out; no machine row has it.
 */
/** @param {Record<string, string | undefined>} [env] */
function namedInstanceId(env = process.env) {
	const id = String(env.WORKER_INSTANCE_ID ?? "").trim();
	return id || null;
}

/**
 * @param {{ userId?: string, pipelineId?: string | null, ttlMs?: number, instanceId?: string | null }} [opts]
 */
export function mintWorkerToken({ userId, pipelineId = null, ttlMs, instanceId = namedInstanceId() } = {}) {
	if (!userId) throw new Error("mintWorkerToken: userId is required");
	if (!config.workerTokenSecret) throw new Error("mintWorkerToken: no worker secret configured");
	const claims = {
		userId,
		pipelineId,
		...(instanceId ? { instanceId } : {}),
		purpose: WORKER_AUTHORIZE_PURPOSE,
		exp: Date.now() + (ttlMs ?? DEFAULT_TTL_MS),
	};
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	const sig = createHmac("sha256", config.workerTokenSecret).update(body).digest("base64url");
	return `${body}.${sig}`;
}

/** Build the full /worker/authorize URL the headless browser should open. */
export function buildAuthorizeUrl({ userId, pipelineId = null } = {}) {
	const token = mintWorkerToken({ userId, pipelineId });
	const u = new URL("/worker/authorize", config.appBaseUrl);
	u.searchParams.set("token", token);
	// Bust persistent Chrome disk cache so deploys aren't stuck on old chunks.
	u.searchParams.set("_cb", String(Date.now()));
	return u.toString();
}
