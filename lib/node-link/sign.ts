/**
 * Signed requests. Every request between nodes carries
 *   x-node-sig: v1.<from>.<to>.<ts>.<nonce>.<sig>
 * where sig is Ed25519 over method, path and query, both node ids, the time, the
 * nonce and the SHA-256 of the body. Naming the receiving node stops a request
 * meant for one machine from being replayed to another.
 *
 * No header is covered. Whatever a route needs besides the body goes in the
 * query: a blob piece's range, size and offset (client.ts; node.ts reads the
 * unsigned headers only from a client of the first version). Answers are not
 * signed: a blob is checked against its hash when its last byte arrives, and
 * the rest (job states and results) is as safe as the connection, which is why
 * a node is reached over https, or plain http on this computer only.
 */

import { fromBase64Url, own, randomBytes, sha256Hex, toBase64Url, utf8 } from "./bytes";
import type { NodeIdentity } from "./identity";
import { MAX_CLOCK_SKEW_S, NODE_ID, NONCE_TTL_MS } from "./protocol";

export interface SigParts {
	from: string;
	to: string;
	ts: number;
	nonce: string;
	sig: string;
}

function canonical(method: string, pathAndQuery: string, p: Omit<SigParts, "sig">, bodySha: string): Uint8Array {
	return utf8(["nl-v1", method.toUpperCase(), pathAndQuery, p.from, p.to, String(p.ts), p.nonce, bodySha].join("\n"));
}

export async function signRequest(id: NodeIdentity, to: string, method: string, pathAndQuery: string, body: Uint8Array | null, now = Date.now()): Promise<string> {
	const parts = { from: id.nodeId, to, ts: Math.floor(now / 1000), nonce: toBase64Url(randomBytes(16)) };
	const msg = canonical(method, pathAndQuery, parts, await sha256Hex(body ?? new Uint8Array()));
	const sig = toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, id.privateKey, own(msg))));
	return `v1.${parts.from}.${parts.to}.${parts.ts}.${parts.nonce}.${sig}`;
}

export function parseSigHeader(header: string | null): SigParts | null {
	if (!header) return null;
	const m = /^v1\.([a-z2-7]{26})\.([a-z2-7]{26})\.(\d{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{86})$/.exec(header);
	if (!m || !NODE_ID.test(m[1]) || !NODE_ID.test(m[2])) return null;
	return { from: m[1], to: m[2], ts: Number(m[3]), nonce: m[4], sig: m[5] };
}

/** Remembers nonces long enough that a replay inside the clock window is always caught. */
export class NonceCache {
	private seen = new Map<string, number>();
	constructor(private ttlMs = NONCE_TTL_MS) {}

	/** False when the nonce was already used. */
	use(key: string, now = Date.now()): boolean {
		if (this.seen.size > 10_000) this.prune(now);
		const until = this.seen.get(key);
		if (until !== undefined && until > now) return false;
		this.seen.set(key, now + this.ttlMs);
		return true;
	}

	prune(now = Date.now()): void {
		for (const [k, until] of this.seen) if (until <= now) this.seen.delete(k);
	}
}

export type VerifyFailure = "missing" | "wrong-node" | "clock" | "replay" | "bad-signature";

/**
 * Checks a parsed header against the request. The caller has already found the
 * sender's public key (from its trusted peers, or from a pairing request's body).
 */
export async function verifyRequest(opts: {
	parts: SigParts;
	self: string;
	publicKey: CryptoKey;
	method: string;
	pathAndQuery: string;
	body: Uint8Array;
	nonces: NonceCache;
	now?: number;
}): Promise<VerifyFailure | null> {
	const { parts } = opts;
	const now = opts.now ?? Date.now();
	if (parts.to !== opts.self) return "wrong-node";
	if (Math.abs(now / 1000 - parts.ts) > MAX_CLOCK_SKEW_S) return "clock";
	const msg = canonical(opts.method, opts.pathAndQuery, parts, await sha256Hex(opts.body));
	let ok = false;
	try {
		ok = await crypto.subtle.verify({ name: "Ed25519" }, opts.publicKey, own(fromBase64Url(parts.sig)), own(msg));
	} catch {
		ok = false;
	}
	if (!ok) return "bad-signature";
	// Only a request with a good signature spends its nonce, so garbage cannot fill the cache.
	if (!opts.nonces.use(`${parts.from}.${parts.nonce}`, now)) return "replay";
	return null;
}
