/**
 * The caller's IP address, for rate limits and per-IP caps only (never for access).
 *
 * Which header to believe depends on who wrote it, because anything the client sends
 * arrives too unless the platform replaces it:
 *
 *  - Cloudflare Workers: Cloudflare's edge sets `cf-connecting-ip` to the address that
 *    connected and drops one the client sent. `x-forwarded-for` there is the client's own
 *    list with Cloudflare's hop appended, so its first entry is whatever the client wrote.
 *  - Vercel: the edge sets `x-real-ip`, `x-vercel-forwarded-for` and `x-forwarded-for` to the
 *    client's address, replacing any the client sent. `cf-connecting-ip` is NOT replaced
 *    there (it passes through as sent), so it is not read on Vercel.
 *  - Anything else (a self-hosted Node server): `CLIENT_IP_HEADER` names the one header the
 *    proxy in front sets (`cf-connecting-ip` behind Cloudflare, `x-real-ip` behind nginx…).
 *    Without it, the last `x-forwarded-for` entry (the hop the nearest proxy appended), then
 *    `x-real-ip`. A server reached directly, with no proxy, has no trustworthy header at all.
 *
 * Null when there is nothing to go on. Runs on Node and on Workers.
 */

/** As `isWorkersRuntime` in lib/build/runtime.ts; repeated because lib/util imports nothing from the app. */
function isWorkersRuntime(): boolean {
	return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function single(value: string | null | undefined): string | null {
	const v = value?.split(",")[0]?.trim();
	return v ? v : null;
}

function lastForwarded(value: string | null | undefined): string | null {
	const hops = (value ?? "")
		.split(",")
		.map((h) => h.trim())
		.filter(Boolean);
	return hops.length > 0 ? hops[hops.length - 1] : null;
}

export type ClientIpPlatform = "workers" | "vercel" | "other";

export function clientIpPlatform(env: Record<string, string | undefined> = process.env): ClientIpPlatform {
	if (isWorkersRuntime()) return "workers";
	if (env.VERCEL) return "vercel";
	return "other";
}

export function clientIp(
	headers: Headers,
	platform: ClientIpPlatform = clientIpPlatform(),
	env: Record<string, string | undefined> = process.env,
): string | null {
	if (platform === "workers") {
		return single(headers.get("cf-connecting-ip")) ?? lastForwarded(headers.get("x-forwarded-for"));
	}
	if (platform === "vercel") {
		return (
			single(headers.get("x-vercel-forwarded-for")) ??
			single(headers.get("x-real-ip")) ??
			single(headers.get("x-forwarded-for"))
		);
	}
	const named = env.CLIENT_IP_HEADER?.trim().toLowerCase();
	if (named) {
		return named === "x-forwarded-for" ? lastForwarded(headers.get(named)) : single(headers.get(named));
	}
	return lastForwarded(headers.get("x-forwarded-for")) ?? single(headers.get("x-real-ip"));
}
