/**
 * App-side minting of short-lived worker authorize URLs and job-scoped
 * artifact upload URLs. The rented container never holds WORKER_TOKEN_SECRET.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { mintWorkerToken, isWorkerAuthConfigured } from "@/lib/mcp/worker-auth";

/**
 * Host headless Chrome on a rented box can actually open, for when the app's
 * own base is not one: the deployment hostname (*.vercel.app) times out from
 * those networks. `WORKER_PAGE_ORIGIN` (https), one of this install's
 * own hosts; no built-in host, since the links it receives carry tokens.
 */
export function publicWorkerPageOrigin(env: Record<string, string | undefined> = process.env): string | null {
	const raw = env.WORKER_PAGE_ORIGIN?.trim();
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return url.protocol === "https:" ? url.origin : null;
	} catch {
		return null;
	}
}

export function workerPageHostReachable(appBaseUrl: string): boolean {
	try {
		const host = new URL(appBaseUrl).hostname.toLowerCase();
		if (host === "vercel.app" || host.endsWith(".vercel.app")) return false;
		return true;
	} catch {
		return false;
	}
}

/** Base for /worker/authorize. A *.vercel.app setting uses WORKER_PAGE_ORIGIN when set, else stays as it is. */
export function workerPageBaseUrl(appBaseUrl: string): string | null {
	const trimmed = appBaseUrl.trim();
	if (!trimmed) return null;
	if (!workerPageHostReachable(trimmed)) return publicWorkerPageOrigin() ?? trimmed.replace(/\/$/, "");
	return trimmed.replace(/\/$/, "");
}

export function mintAuthorizeUrl(opts: {
	userId: string;
	pipelineId?: string | null;
	instanceId?: string | null;
	/**
	 * Editor session this page is being opened for. The box uses one page per
	 * session, so the session id is part of what identifies the page — not just
	 * context the page happens to need.
	 */
	sessionId?: string | null;
	templateId?: string | null;
	appBaseUrl: string;
	/** "/live" for the compositor page; default /worker. */
	next?: "/live" | "/worker";
}): string | null {
	if (!isWorkerAuthConfigured()) return null;
	try {
		const token = mintWorkerToken({
			userId: opts.userId,
			pipelineId: opts.pipelineId ?? null,
			sessionId: opts.sessionId ?? null,
			templateId: opts.templateId ?? null,
			// /worker/authorize checks this machine may still serve the user.
			instanceId: opts.instanceId ?? null,
		});
		const base = workerPageBaseUrl(opts.appBaseUrl);
		if (!base) return null;
		const u = new URL("/worker/authorize", base);
		u.searchParams.set("token", token);
		u.searchParams.set("_cb", String(Date.now()));
		if (opts.instanceId) u.searchParams.set("instanceId", opts.instanceId);
		if (opts.next === "/live") u.searchParams.set("next", "/live");
		return u.toString();
	} catch {
		return null;
	}
}

const ARTIFACT_PURPOSE = "worker-artifact";
/**
 * The upload link is minted with the lease and used when the job ends. A
 * Street Interview of twelve lines runs past two hours on a 3090, and a
 * three-line one took 31 minutes (job a5fceadd, 2026-11-04) and lost its
 * video to the old 30-minute link. The token only allows writing that
 * job's own files, so a long life costs little.
 */
const ARTIFACT_TTL_MS = 6 * 60 * 60 * 1000;

export interface ArtifactTokenClaims {
	purpose: typeof ARTIFACT_PURPOSE;
	userId: string;
	jobId: string;
	exp: number;
}

function artifactSecret(): string {
	const secret = process.env.WORKER_TOKEN_SECRET;
	if (!secret) {
		throw new Error("WORKER_TOKEN_SECRET is required to mint artifact upload URLs");
	}
	return secret;
}

export function mintArtifactUploadUrl(opts: {
	userId: string;
	jobId: string;
	appBaseUrl: string;
	ttlMs?: number;
}): string {
	const payload: ArtifactTokenClaims = {
		purpose: ARTIFACT_PURPOSE,
		userId: opts.userId,
		jobId: opts.jobId,
		exp: Date.now() + (opts.ttlMs ?? ARTIFACT_TTL_MS),
	};
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const sig = createHmac("sha256", artifactSecret()).update(body).digest("base64url");
	const token = `${body}.${sig}`;
	const base = workerPageBaseUrl(opts.appBaseUrl);
	if (!base) {
		throw new Error("appBaseUrl is required to mint an artifact upload URL");
	}
	const u = new URL("/api/worker/artifact", base);
	u.searchParams.set("token", token);
	return u.toString();
}

export function verifyArtifactToken(
	token: string | null | undefined,
): ArtifactTokenClaims | null {
	if (!token || !process.env.WORKER_TOKEN_SECRET) return null;
	const [body, sig] = token.split(".");
	if (!body || !sig) return null;
	const expected = createHmac("sha256", process.env.WORKER_TOKEN_SECRET)
		.update(body)
		.digest("base64url");
	const sigBuf = Buffer.from(sig, "base64url");
	const expectedBuf = Buffer.from(expected, "base64url");
	if (sigBuf.length !== expectedBuf.length) return null;
	try {
		if (!timingSafeEqual(sigBuf, expectedBuf)) return null;
	} catch {
		return null;
	}
	let claims: ArtifactTokenClaims;
	try {
		claims = JSON.parse(Buffer.from(body, "base64url").toString()) as ArtifactTokenClaims;
	} catch {
		return null;
	}
	if (claims.purpose !== ARTIFACT_PURPOSE) return null;
	if (!claims.userId || !claims.jobId) return null;
	if (!claims.exp || Date.now() > claims.exp) return null;
	return claims;
}
