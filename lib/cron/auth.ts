/**
 * The one check every scheduled route (app/api/cron/**) runs first.
 *
 * - `CRON_SECRET` set: the request must carry `Authorization: Bearer <secret>`
 *   (what Vercel's cron invoker sends), compared in constant time. Anything
 *   else is 401. The secret is never read from the query string.
 * - `CRON_SECRET` unset or empty: refused with 503 naming the variable (fail
 *   closed), so a self-hosted copy that never set it does not expose its crons.
 *   The one exception is local development: `NODE_ENV` is not "production",
 *   the app is not on Vercel, and the request's own hostname (and any
 *   forwarded host) is localhost / 127.0.0.1 / ::1. A deployed site is reached
 *   by its real hostname, so the exception cannot apply there.
 *
 * Returns the refusal to send, or null when the request may run.
 */

import { createHash, timingSafeEqual } from "node:crypto";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hostnameOf(hostHeader: string): string {
	const first = hostHeader.split(",")[0]?.trim().toLowerCase() ?? "";
	if (first.startsWith("[")) return first.slice(0, first.indexOf("]") + 1);
	return first.replace(/:\d+$/, "");
}

/** Local development only: never true in production builds, on Vercel, or for a non-loopback host. */
export function isLocalDevRequest(request: Request): boolean {
	if (process.env.NODE_ENV === "production") return false;
	if (process.env.VERCEL) return false;
	let hostname: string;
	try {
		hostname = new URL(request.url).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (!LOOPBACK_HOSTS.has(hostname)) return false;
	const forwarded = request.headers.get("x-forwarded-host");
	if (forwarded && !LOOPBACK_HOSTS.has(hostnameOf(forwarded))) return false;
	return true;
}

/** Constant-time compare: both sides hashed first so their lengths never matter. */
function sameSecret(given: string, expected: string): boolean {
	const a = createHash("sha256").update(given).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

export function cronRefusal(request: Request): Response | null {
	const secret = process.env.CRON_SECRET ?? "";
	if (!secret) {
		if (isLocalDevRequest(request)) return null;
		return Response.json(
			{ error: "CRON_SECRET is not set. Scheduled routes refuse every request until it is." },
			{ status: 503 },
		);
	}
	const header = request.headers.get("authorization") ?? "";
	if (!sameSecret(header, `Bearer ${secret}`)) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	return null;
}
