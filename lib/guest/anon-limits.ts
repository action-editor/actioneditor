/**
 * Bounds for routes anyone can post to without an account (guest events,
 * browser AI telemetry and crash reports): who is calling, how often, and how
 * big a body is read. Each of those routes inserts rows, so an id the caller
 * picks for itself (a guest id, a session id) can never be the only limit:
 * a script just picks a new one per request.
 *
 * The counts live in the instance's memory, like the other limiters here
 * (lib/payments/guest-checkout.ts): they slow a script down without being an
 * exact count across instances. Runs on Node and Cloudflare Workers.
 */

import { clientIp } from "@/lib/util/client-ip";

/**
 * The caller's address, for rate limits only: lib/util/client-ip.ts, which
 * knows which header each platform sets (on Vercel `cf-connecting-ip` is the
 * caller's own and is not read). "unknown" when there is nothing to go on.
 */
export function anonClientIp(headers: Headers): string {
	return clientIp(headers) ?? "unknown";
}

/**
 * A sliding-window counter per key. When the key table is full the least
 * recently used key goes, never the whole table: clearing it all would let a
 * caller that floods new keys reset everyone's count, its own included.
 */
export class WindowLimiter {
	private readonly hits = new Map<string, number[]>();

	constructor(
		private readonly max: number,
		private readonly windowMs: number,
		private readonly maxKeys = 5000,
	) {}

	/** Counts one hit; true when the key is over its limit (the hit is still counted). */
	limited(key: string, now: number = Date.now()): boolean {
		const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
		recent.push(now);
		// Re-insert so the Map's order is least recently used first.
		this.hits.delete(key);
		this.hits.set(key, recent.length > this.max + 1 ? recent.slice(-(this.max + 1)) : recent);
		while (this.hits.size > this.maxKeys) {
			const oldest = this.hits.keys().next().value;
			if (oldest === undefined) break;
			this.hits.delete(oldest);
		}
		return recent.length > this.max;
	}

	/** Test seam. */
	reset(): void {
		this.hits.clear();
	}
}

/**
 * The request body as text, or null when it is bigger than `maxBytes` (by its
 * Content-Length, or by what arrives: the stream is read only that far).
 */
export async function readBodyCapped(request: Request, maxBytes: number): Promise<string | null> {
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => {});
			return null;
		}
		chunks.push(value);
	}
	const all = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) {
		all.set(c, at);
		at += c.byteLength;
	}
	return new TextDecoder().decode(all);
}

/** `readBodyCapped`, then JSON. `tooLarge` when over the cap, `invalid` when not JSON. */
export async function readJsonCapped(
	request: Request,
	maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: "tooLarge" | "invalid" }> {
	const text = await readBodyCapped(request, maxBytes);
	if (text === null) return { ok: false, reason: "tooLarge" };
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false, reason: "invalid" };
	}
}
