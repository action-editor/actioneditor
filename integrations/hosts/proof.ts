/**
 * Proof that a "site_key" host (integrations/hosts/apps.ts; WordPress is the
 * first) holds a key: the one outbound request Action Editor makes to a site, at connect / re-key time only (otherwise "pull, not
 * push" stands: the site signs launch tokens and we never call it).
 *
 * Why: the key is the site's identity and its URL is only a claim. An OAuth
 * grant proves which Action Editor account is connecting, never which site:
 * clients are public and self-registered, so anyone can register one whose
 * redirect URI is on someone else's site and read the code from their own
 * address bar. So when a key or owner would change, we ask the URL itself.
 *
 * The request (GET, no body, no cookies, no redirects followed, 5 s, 16 KiB):
 *
 *     the host app's proof URL with c=<challenge> and n=<proof_nonce>; for WordPress
 *     {site_url}/?rest_route=/action-editor/v1/proof&c=<challenge>&n=<proof_nonce>
 *
 *   c  43 chars of base64url (32 random bytes), fresh per request.
 *   n  the `proof_nonce` the plugin put in its own POST /api/hosts/connections
 *      body: random, 22–128 chars of [A-Za-z0-9_-], kept by the plugin (per
 *      blog, never network-wide) together with the pending key pair for at
 *      most a few minutes. The plugin answers ONLY when `n` matches a pending
 *      connect of its own, and only with that pending key. Without this, the
 *      proof route would be a public oracle: anyone could make a site sign a
 *      proof for its key and POST that key to their own account (re-owning the
 *      site), or race a real connect for the pending key it just disclosed.
 *
 * For WordPress, `?rest_route=` works with plain permalinks and, on a subdirectory multisite,
 * still routes by path to the right blog (example.com/b answers for blog b
 * only, with blog b's options).
 *
 * The answer (200, JSON):
 *
 *     { "sig": base64url(Ed25519 signature, 64 bytes, no padding),
 *       "public_key": the pending public key, exactly as POSTed (standard base64),
 *       "site_url": the site's home URL,
 *       ...per-app facts, kept by the app's proofMeta (WordPress: "blog_id",
 *       an optional positive integer, get_current_blog_id()) }
 *
 * signed (sodium_crypto_sign_detached, with the PENDING secret key) over the
 * UTF-8 bytes of
 *
 *     "ae-host-proof-v1\n" + c + "\n" + site_url + "\n" + public_key
 *
 * where site_url is normalised by the app (for WordPress as integrations/hosts/external-id.ts does it): scheme
 * and host lower-case, no default port, no query or fragment, no trailing
 * slash (untrailingslashit( home_url() ) on a site whose host is lower-case).
 * We accept the answer only if site_url normalises to the URL being connected
 * (a staging copy answering with another home URL fails), public_key equals
 * the key being registered, and the signature checks out against that key.
 *
 * The "ae-host-proof-v1\n" prefix keeps a proof from ever being a launch token
 * (those sign a base64url string, which has no "\n") or a rotation signature.
 *
 * Rotation (no request to the site): a site that still has its current key
 * re-keys by sending `rotation_signature`, base64url Ed25519 by the CURRENT
 * key over
 *
 *     "ae-host-rotate-v1\n" + connection_id + "\n" + site_url + "\n" + new_public_key
 *
 * SSRF guard ({@link runSiteProof}): https only (http only for localhost /
 * 127.0.0.1 / [::1] when the caller allows loopback, i.e. local development);
 * port 443 or 8443; no credentials in the URL; the host is resolved once and
 * EVERY address must be public unicast (no private, loopback, link-local,
 * CGNAT, multicast, reserved, documentation, NAT64, 6to4, Teredo, IPv6
 * unique-local or IPv4-mapped private), and the connection then goes to the
 * vetted address itself (the transport gets `address` and must not resolve
 * again: {@link nodeProofTransport} pins it with a custom `lookup`, while TLS
 * still checks the certificate against the host name), so DNS rebinding
 * between check and connect cannot move it. One 5 s deadline covers DNS,
 * connect, headers and body; the body is capped at 16 KiB.
 *
 * On Cloudflare Workers node:http takes no pinned socket, so the transport
 * there is {@link pinnedProofTransport}: the same request over a socket
 * opened to the vetted address (lib/rss/pinned-request.ts). Where that
 * runtime cannot both pin the address and check the certificate against the
 * host name, the request is not sent and the proof fails as "unreachable".
 *
 * The transport and resolver are injected so tests never touch the network.
 */

import { verify as cryptoVerify, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { isWorkersRuntime } from "../../lib/build/runtime";
import { requestPinned } from "../../lib/rss/pinned-request";
import { ed25519PublicKeyFromBase64 } from "./launch-token";
import type { HostAppDefinition } from "./apps";

export const PROOF_MESSAGE_PREFIX = "ae-host-proof-v1";
export const ROTATION_MESSAGE_PREFIX = "ae-host-rotate-v1";
export const PROOF_TIMEOUT_MS = 5_000;
export const PROOF_MAX_BYTES = 16 * 1024;
export const PROOF_ALLOWED_HTTPS_PORTS: readonly number[] = [443, 8443];

const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
const SIG_B64URL = /^[A-Za-z0-9_-]{86}$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export type ProofError =
	| "no_nonce"
	| "bad_url"
	| "credentials_in_url"
	| "not_https"
	| "port_not_allowed"
	| "dns_failed"
	| "private_address"
	| "unreachable"
	| "timeout"
	| "redirect"
	| "http_status"
	| "too_large"
	| "bad_json"
	| "public_key_mismatch"
	| "site_url_mismatch"
	| "bad_signature";

export interface ProofFetchRequest {
	/** The proof URL; its host is for TLS (SNI and certificate) and the Host header only. */
	url: URL;
	/** The vetted address to connect to; the transport must not resolve the host again. */
	address: string;
	family: 4 | 6;
	signal: AbortSignal;
	maxBytes: number;
}

export interface ProofFetchResponse {
	status: number;
	body: Uint8Array;
	/** True when the transport stopped reading because the body passed `maxBytes`. */
	truncated?: boolean;
}

/** Must not follow redirects. Rejections count as "unreachable". */
export type ProofTransport = (req: ProofFetchRequest) => Promise<ProofFetchResponse>;
export type ProofResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface SiteProofDeps {
	transport: ProofTransport;
	resolve: ProofResolver;
	/** Local development only: allow http and loopback addresses for localhost / 127.0.0.1 / [::1]. */
	allowLoopback?: boolean;
	/** Tests only. */
	challenge?: () => string;
	timeoutMs?: number;
	maxBytes?: number;
}

export type SiteProofResult = { ok: true; meta: Record<string, unknown> } | { ok: false; error: ProofError };

export function proofMessage(challenge: string, siteUrl: string, publicKeyB64: string): string {
	return `${PROOF_MESSAGE_PREFIX}\n${challenge}\n${siteUrl}\n${publicKeyB64}`;
}

export function rotationMessage(connectionId: string, siteUrl: string, newPublicKeyB64: string): string {
	return `${ROTATION_MESSAGE_PREFIX}\n${connectionId}\n${siteUrl}\n${newPublicKeyB64}`;
}

/** Ed25519 check of a base64url signature (64 bytes) over a UTF-8 message. */
export function verifySiteSignature(publicKeyB64: string, message: string, sigB64url: unknown): boolean {
	if (typeof sigB64url !== "string" || !SIG_B64URL.test(sigB64url)) return false;
	const key = ed25519PublicKeyFromBase64(publicKeyB64);
	if (!key) return false;
	const sig = Buffer.from(sigB64url, "base64url");
	if (sig.length !== 64) return false;
	try {
		return cryptoVerify(null, Buffer.from(message, "utf8"), key, sig);
	} catch {
		return false;
	}
}

/** The proof URL for a normalised site URL, where the host app asks (integrations/hosts/apps.ts). */
export function proofUrl(app: HostAppDefinition, siteUrl: string, challenge: string, nonce: string): URL {
	if (!app.proofUrl) throw new Error(`host app ${app.id} has no proof URL`);
	return app.proofUrl(siteUrl, challenge, nonce);
}

// ── Addresses ──────────────────────────────────────────────────────────────

function parseIPv4(s: string): number[] | null {
	const parts = s.split(".");
	if (parts.length !== 4) return null;
	const out: number[] = [];
	for (const p of parts) {
		if (!/^\d{1,3}$/.test(p)) return null;
		const n = Number(p);
		if (n > 255) return null;
		out.push(n);
	}
	return out;
}

/** Eight 16-bit groups, or null. Accepts "::" compression and a dotted IPv4 tail; no zone ids. */
function parseIPv6(s: string): number[] | null {
	if (s.includes("%")) return null;
	let head = s;
	let tail: number[] = [];
	const lastColon = s.lastIndexOf(":");
	if (s.slice(lastColon + 1).includes(".")) {
		const v4 = parseIPv4(s.slice(lastColon + 1));
		if (!v4) return null;
		tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
		head = s.slice(0, lastColon + 1);
		// "…:6:1.2.3.4" → "…:6"; a "::" just before the IPv4 part stays.
		if (!head.endsWith("::")) head = head.slice(0, -1);
	}
	const groups = (part: string): number[] | null => {
		if (part === "") return [];
		const out: number[] = [];
		for (const g of part.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
			out.push(Number.parseInt(g, 16));
		}
		return out;
	};
	const want = 8 - tail.length;
	const dbl = head.indexOf("::");
	let words: number[];
	if (dbl >= 0) {
		if (head.indexOf("::", dbl + 1) >= 0) return null;
		const left = groups(head.slice(0, dbl));
		const right = groups(head.slice(dbl + 2));
		if (!left || !right) return null;
		const fill = want - left.length - right.length;
		if (fill < 1) return null;
		words = [...left, ...new Array<number>(fill).fill(0), ...right];
	} else {
		const all = groups(head);
		if (!all || all.length !== want) return null;
		words = all;
	}
	const res = [...words, ...tail];
	return res.length === 8 ? res : null;
}

function inV4(a: number[], base: [number, number, number, number], bits: number): boolean {
	const ip = ((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0;
	const net = ((base[0] << 24) | (base[1] << 16) | (base[2] << 8) | base[3]) >>> 0;
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	return (ip & mask) === (net & mask);
}

const V4_BLOCKED: Array<[[number, number, number, number], number]> = [
	[[0, 0, 0, 0], 8], // "this network"
	[[10, 0, 0, 0], 8], // private
	[[100, 64, 0, 0], 10], // CGNAT
	[[127, 0, 0, 0], 8], // loopback
	[[169, 254, 0, 0], 16], // link-local (cloud metadata)
	[[172, 16, 0, 0], 12], // private
	[[192, 0, 0, 0], 24], // IETF protocol assignments
	[[192, 0, 2, 0], 24], // TEST-NET-1
	[[192, 88, 99, 0], 24], // 6to4 relay anycast
	[[192, 168, 0, 0], 16], // private
	[[198, 18, 0, 0], 15], // benchmarking
	[[198, 51, 100, 0], 24], // TEST-NET-2
	[[203, 0, 113, 0], 24], // TEST-NET-3
	[[224, 0, 0, 0], 4], // multicast
	[[240, 0, 0, 0], 4], // reserved, broadcast
];

function isPublicV4(a: number[]): boolean {
	return !V4_BLOCKED.some(([base, bits]) => inV4(a, base, bits));
}

/** Whether `w` (8 groups) starts with `prefix` groups under a `bits`-long mask. */
function inV6(w: number[], prefix: number[], bits: number): boolean {
	for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
		const m = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
		if ((w[i] & m) !== ((prefix[i] ?? 0) & m)) return false;
	}
	return true;
}

function isPublicV6(w: number[]): boolean {
	// IPv4-mapped (::ffff:a.b.c.d): judged as the IPv4 address it carries.
	if (inV6(w, [0, 0, 0, 0, 0, 0xffff], 96)) {
		return isPublicV4([w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff]);
	}
	// Only global unicast (2000::/3) is reachable on the public internet; that
	// excludes ::, ::1, IPv4-compatible, 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64),
	// 100::/64 (discard), fc00::/7 (unique local), fe80::/10 (link-local),
	// fec0::/10 (site-local) and ff00::/8 (multicast).
	if (!inV6(w, [0x2000], 3)) return false;
	if (inV6(w, [0x2001, 0], 23)) return false; // IETF protocol assignments, incl. Teredo 2001::/32
	if (inV6(w, [0x2001, 0x0db8], 32)) return false; // documentation
	if (inV6(w, [0x2002], 16)) return false; // 6to4 (carries an IPv4 address)
	if (inV6(w, [0x3fff, 0], 20)) return false; // documentation (RFC 9637)
	return true;
}

/** Whether an IP address (v4 or v6, no brackets) is public unicast. Anything unparseable is not. */
export function isPublicAddress(address: string): boolean {
	const v = isIP(address);
	if (v === 4) {
		const a = parseIPv4(address);
		return a !== null && isPublicV4(a);
	}
	if (v === 6) {
		const w = parseIPv6(address);
		return w !== null && isPublicV6(w);
	}
	return false;
}

function isLoopbackAddress(address: string): boolean {
	if (isIP(address) === 4) {
		const a = parseIPv4(address);
		return a !== null && a[0] === 127;
	}
	const w = isIP(address) === 6 ? parseIPv6(address) : null;
	if (!w) return false;
	if (inV6(w, [0, 0, 0, 0, 0, 0xffff], 96)) return w[6] >> 8 === 127;
	return w.every((g, i) => g === (i === 7 ? 1 : 0));
}

// ── The proof ──────────────────────────────────────────────────────────────

class ProofFail extends Error {
	constructor(readonly code: ProofError) {
		super(code);
	}
}

/** Vets the URL and resolves it to one connectable address. */
async function vetTarget(
	siteUrl: string,
	deps: Pick<SiteProofDeps, "resolve" | "allowLoopback">,
): Promise<{ address: string; family: 4 | 6 }> {
	let u: URL;
	try {
		u = new URL(siteUrl);
	} catch {
		throw new ProofFail("bad_url");
	}
	if (u.username || u.password) throw new ProofFail("credentials_in_url");
	const loopbackHost = LOOPBACK_HOSTS.has(u.hostname);
	const devLoopback = Boolean(deps.allowLoopback) && loopbackHost;
	if (u.protocol === "http:") {
		if (!devLoopback) throw new ProofFail("not_https");
	} else if (u.protocol === "https:") {
		const port = u.port ? Number(u.port) : 443;
		if (!devLoopback && !PROOF_ALLOWED_HTTPS_PORTS.includes(port)) throw new ProofFail("port_not_allowed");
	} else {
		throw new ProofFail("not_https");
	}
	const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
	let addresses: Array<{ address: string; family: number }>;
	if (isIP(host)) {
		addresses = [{ address: host, family: isIP(host) }];
	} else {
		try {
			addresses = await deps.resolve(host);
		} catch {
			throw new ProofFail("dns_failed");
		}
	}
	if (!Array.isArray(addresses) || addresses.length === 0) throw new ProofFail("dns_failed");
	// Every address must pass, not just the first: a name that also resolves
	// inside a private network is refused outright.
	for (const a of addresses) {
		const ok = devLoopback ? isLoopbackAddress(a.address) || isPublicAddress(a.address) : isPublicAddress(a.address);
		if (!ok) throw new ProofFail("private_address");
	}
	// IPv4 first: a serverless runtime may have no IPv6 route out.
	const chosen = addresses.find((a) => isIP(a.address) === 4) ?? addresses[0];
	return { address: chosen.address, family: isIP(chosen.address) === 6 ? 6 : 4 };
}

function readAnswer(
	body: Uint8Array,
	args: { app: HostAppDefinition; siteUrl: string; publicKey: string; challenge: string },
): { meta: Record<string, unknown> } {
	let json: unknown;
	try {
		json = JSON.parse(Buffer.from(body).toString("utf8"));
	} catch {
		throw new ProofFail("bad_json");
	}
	if (!json || typeof json !== "object" || Array.isArray(json)) throw new ProofFail("bad_json");
	const a = json as Record<string, unknown>;
	if (a.public_key !== args.publicKey) throw new ProofFail("public_key_mismatch");
	if (args.app.normalizeExternalId(a.site_url) !== args.siteUrl) throw new ProofFail("site_url_mismatch");
	if (!verifySiteSignature(args.publicKey, proofMessage(args.challenge, args.siteUrl, args.publicKey), a.sig)) {
		throw new ProofFail("bad_signature");
	}
	return { meta: args.app.proofMeta?.(a) ?? {} };
}

/**
 * Ask `siteUrl` to prove it holds the private half of `publicKey` (see the
 * file header). `siteUrl` must already be normalised. Never throws.
 */
export async function runSiteProof(
	deps: SiteProofDeps,
	args: { app: HostAppDefinition; siteUrl: string; publicKey: string; nonce: unknown },
): Promise<SiteProofResult> {
	if (args.app.authMethod !== "site_key" || !args.app.proofUrl) return { ok: false, error: "bad_url" };
	if (typeof args.nonce !== "string" || !NONCE.test(args.nonce)) return { ok: false, error: "no_nonce" };
	const nonce = args.nonce;
	const timeoutMs = deps.timeoutMs ?? PROOF_TIMEOUT_MS;
	const maxBytes = deps.maxBytes ?? PROOF_MAX_BYTES;
	const challenge = deps.challenge?.() ?? randomBytes(32).toString("base64url");
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new ProofFail("timeout"));
		}, timeoutMs);
	});
	const work = async (): Promise<{ meta: Record<string, unknown> }> => {
		const target = await vetTarget(args.siteUrl, deps);
		let res: ProofFetchResponse;
		try {
			res = await deps.transport({
				url: proofUrl(args.app, args.siteUrl, challenge, nonce),
				address: target.address,
				family: target.family,
				signal: controller.signal,
				maxBytes,
			});
		} catch {
			throw new ProofFail(controller.signal.aborted ? "timeout" : "unreachable");
		}
		if (res.status >= 300 && res.status < 400) throw new ProofFail("redirect");
		if (res.status !== 200) throw new ProofFail("http_status");
		if (res.truncated || res.body.byteLength > maxBytes) throw new ProofFail("too_large");
		return readAnswer(res.body, { app: args.app, siteUrl: args.siteUrl, publicKey: args.publicKey, challenge });
	};
	try {
		const { meta } = await Promise.race([work(), deadline]);
		return { ok: true, meta };
	} catch (e) {
		return { ok: false, error: e instanceof ProofFail ? e.code : "unreachable" };
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

// ── The real network ───────────────────────────────────────────────────────

/** DNS through the system resolver (getaddrinfo), every address. */
export const nodeProofResolver: ProofResolver = async (hostname) => {
	const all = await dnsLookup(hostname, { all: true, verbatim: true });
	return all.map((a) => ({ address: a.address, family: a.family }));
};

type LookupCallback = (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void;

/**
 * GET with Node's http(s), connecting only to the vetted address: the custom
 * `lookup` answers every resolution with it (so no second DNS query can be
 * rebound), TLS still verifies the certificate for the host name, redirects
 * are never followed (node:http does not), and the body stops at `maxBytes`.
 * No agent (no pooled sockets, no proxy), no cookies, no credentials.
 */
export const nodeProofTransport: ProofTransport = (req) =>
	new Promise<ProofFetchResponse>((resolve, reject) => {
		const isHttps = req.url.protocol === "https:";
		const host = req.url.hostname.replace(/^\[(.*)\]$/, "$1");
		const pinned = (_h: string, opts: unknown, cb: LookupCallback) => {
			const callback = typeof opts === "function" ? (opts as LookupCallback) : cb;
			const all = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all;
			if (all) callback(null, [{ address: req.address, family: req.family }]);
			else callback(null, req.address, req.family);
		};
		const options: https.RequestOptions = {
			method: "GET",
			host,
			port: req.url.port ? Number(req.url.port) : isHttps ? 443 : 80,
			path: `${req.url.pathname}${req.url.search}`,
			headers: { accept: "application/json", "user-agent": "ActionEditor-SiteProof/1", connection: "close" },
			agent: false,
			lookup: pinned as unknown as https.RequestOptions["lookup"],
			signal: req.signal,
			maxHeaderSize: 16 * 1024,
			...(isHttps && !isIP(host) ? { servername: host } : {}),
		};
		const r = (isHttps ? https : http).request(options, (res) => {
			const status = res.statusCode ?? 0;
			const declared = Number(res.headers["content-length"]);
			if (status !== 200 || (Number.isFinite(declared) && declared > req.maxBytes)) {
				res.destroy();
				resolve({ status, body: new Uint8Array(0), truncated: status === 200 });
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			let done = false;
			res.on("data", (c: Buffer) => {
				if (done) return;
				size += c.length;
				if (size > req.maxBytes) {
					done = true;
					res.destroy();
					resolve({ status, body: new Uint8Array(0), truncated: true });
					return;
				}
				chunks.push(c);
			});
			res.on("end", () => {
				if (!done) resolve({ status, body: Buffer.concat(chunks) });
			});
			res.on("error", reject);
		});
		r.on("error", reject);
		r.end();
	});

/**
 * The same GET through requestPinned (lib/rss/pinned-request.ts), for a
 * runtime where node:http cannot be pinned (Cloudflare Workers): the socket
 * opens only to the vetted address, the certificate is checked against the
 * host name, a redirect is answered and not followed, and the body stops at
 * `maxBytes`. A request that cannot be pinned there is rejected, never sent
 * another way.
 */
export const pinnedProofTransport: ProofTransport = async (req) => {
	const isHttps = req.url.protocol === "https:";
	const res = await requestPinned(
		req.url,
		{
			addresses: [{ address: req.address, family: req.family }],
			port: req.url.port ? Number(req.url.port) : isHttps ? 443 : 80,
			hostname: req.url.hostname.replace(/^\[(.*)\]$/, "$1"),
			tls: isHttps,
		},
		{
			method: "GET",
			headers: { accept: "application/json", "user-agent": "ActionEditor-SiteProof/1" },
			signal: req.signal,
		},
	);
	const { status } = res;
	const length = res.headers.get("content-length");
	const declared = length === null ? Number.NaN : Number(length);
	if (status !== 200 || (Number.isFinite(declared) && declared > req.maxBytes)) {
		await res.body?.cancel().catch(() => {});
		return { status, body: new Uint8Array(0), truncated: status === 200 };
	}
	if (!res.body) return { status, body: new Uint8Array(0) };
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		size += value.byteLength;
		if (size > req.maxBytes) {
			await reader.cancel().catch(() => {});
			return { status, body: new Uint8Array(0), truncated: true };
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { status, body };
};

/** The production dependencies on Node. `allowLoopback` only in local development. */
export function nodeSiteProofDeps(opts: { allowLoopback?: boolean } = {}): SiteProofDeps {
	return { transport: nodeProofTransport, resolve: nodeProofResolver, allowLoopback: Boolean(opts.allowLoopback) };
}

/**
 * The production dependencies of the server this runs on: node:http on Node,
 * {@link pinnedProofTransport} on Cloudflare Workers. The resolver is the
 * same (node:dns answers there too); every address it gives is vetted either
 * way, and the connection goes to the vetted address.
 */
export function siteProofDeps(opts: { allowLoopback?: boolean } = {}): SiteProofDeps {
	if (!isWorkersRuntime()) return nodeSiteProofDeps(opts);
	return { transport: pinnedProofTransport, resolve: nodeProofResolver, allowLoopback: Boolean(opts.allowLoopback) };
}
