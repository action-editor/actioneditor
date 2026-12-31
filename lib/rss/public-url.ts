/**
 * SSRF-safe requests to addresses users supply (RSS feeds, website pages,
 * media links, webhook forwards): public http(s) only, no private, loopback or
 * link-local address (including after redirects), and the request is sent to
 * the address that was checked, not to a second lookup's answer
 * (requestPublicUrl). Feed bodies are size-capped.
 *
 * The same on Node and on Cloudflare Workers: the name is looked up once
 * (node:dns, which workerd answers too), every address is checked here, and
 * the socket is opened to a checked address (lib/rss/pinned-request.ts says
 * how on each). A request Workers cannot pin is refused, not sent unpinned.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type PinnedAddress, type PinnedConnect, requestPinned } from "./pinned-request";
import { PUBLIC_DOC_MAX_BYTES, feedTooLargeMessage } from "./types";

const BLOCKED_HOSTS = new Set([
	"localhost",
	"metadata.google.internal",
	"metadata.google.com",
]);

export class RssFetchError extends Error {
	readonly status: number;
	constructor(message: string, status = 422) {
		super(message);
		this.name = "RssFetchError";
		this.status = status;
	}
}

/** Why an address was refused before anything was sent to it. */
export type RefusedBecause = "invalid" | "not-http" | "credentials" | "private" | "unresolved";

/**
 * An address refused before any request was sent: not a valid http(s) URL, a
 * private or local host, or a host name that did not resolve. An
 * RssFetchError, so feed and website callers keep the messages they had.
 */
export class PublicUrlRefused extends RssFetchError {
	readonly because: RefusedBecause;
	constructor(because: RefusedBecause, message: string) {
		super(message);
		this.because = because;
	}
}

function ipv4Octets(ip: string): number[] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) return null;
	const oct = m.slice(1).map(Number);
	if (oct.some((n) => n > 255)) return null;
	return oct;
}

/** IPv4 ranges (address, prefix length) where no public host is reached. */
const NOT_PUBLIC_V4: ReadonlyArray<readonly [readonly [number, number, number, number], number]> = [
	[[0, 0, 0, 0], 8], // "this network"; 0.0.0.0 reaches this machine on most systems
	[[10, 0, 0, 0], 8], // private
	[[100, 64, 0, 0], 10], // carrier-grade NAT
	[[127, 0, 0, 0], 8], // loopback
	[[169, 254, 0, 0], 16], // link-local, cloud metadata
	[[172, 16, 0, 0], 12], // private
	[[192, 0, 0, 0], 24], // IETF protocol assignments
	[[192, 0, 2, 0], 24], // documentation (TEST-NET-1)
	[[192, 88, 99, 0], 24], // 6to4 relay anycast, deprecated with 6to4
	[[192, 168, 0, 0], 16], // private
	[[198, 18, 0, 0], 15], // benchmarking
	[[198, 51, 100, 0], 24], // documentation (TEST-NET-2)
	[[203, 0, 113, 0], 24], // documentation (TEST-NET-3)
	[[224, 0, 0, 0], 4], // multicast
	[[240, 0, 0, 0], 4], // reserved, with the broadcast address 255.255.255.255
];

function isPublicV4(octets: number[]): boolean {
	const ip = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
	return !NOT_PUBLIC_V4.some(([net, bits]) => {
		const base = ((net[0] << 24) | (net[1] << 16) | (net[2] << 8) | net[3]) >>> 0;
		const mask = (0xffffffff << (32 - bits)) >>> 0;
		// & gives a signed number; >>> 0 makes it unsigned again, like `base`.
		return ((ip & mask) >>> 0) === base;
	});
}

/**
 * The eight 16-bit groups of an IPv6 address, or null when `raw` is not one.
 * Takes "::" and a trailing dotted quad (::ffff:1.2.3.4); an address with a
 * zone id (fe80::1%eth0) is not taken.
 */
function ipv6Groups(raw: string): number[] | null {
	if (raw.includes("%") || isIP(raw) !== 6) return null;
	// A trailing dotted quad is the last two groups: ::ffff:1.2.3.4 is ::ffff:102:304.
	const lastColon = raw.lastIndexOf(":");
	const quad = ipv4Octets(raw.slice(lastColon + 1));
	const hex = quad
		? `${raw.slice(0, lastColon + 1)}${((quad[0] << 8) | quad[1]).toString(16)}:${((quad[2] << 8) | quad[3]).toString(16)}`
		: raw;
	const halves = hex.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	// "::" stands for one or more groups of zeros.
	const zeros = 8 - head.length - tail.length;
	if (halves.length === 2 ? zeros < 1 : zeros !== 0) return null;
	const groups = [...head, ...new Array<string>(zeros).fill("0"), ...tail];
	if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
	return groups.map((g) => Number.parseInt(g, 16));
}

/** Whether `groups` starts with the first `bits` bits of `prefix` (groups not given are zero). */
function inV6(groups: number[], prefix: number[], bits: number): boolean {
	for (let i = 0, left = bits; left > 0; i++, left -= 16) {
		const mask = left >= 16 ? 0xffff : (0xffff << (16 - left)) & 0xffff;
		if ((groups[i] & mask) !== ((prefix[i] ?? 0) & mask)) return false;
	}
	return true;
}

function isPublicV6(groups: number[]): boolean {
	// IPv4-mapped ::ffff:0:0/96, and NAT64's well-known prefix 64:ff9b::/96,
	// which a translator sends on to the IPv4 address in its last 32 bits: each
	// is judged as the IPv4 address it carries. A resolver on an IPv6-only
	// network with DNS64 answers every IPv4-only host in the second form.
	if (inV6(groups, [0, 0, 0, 0, 0, 0xffff], 96) || inV6(groups, [0x64, 0xff9b], 96)) {
		return isPublicV4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
	}
	// Every public IPv6 host is in global unicast, 2000::/3. That leaves out
	// ::, ::1, IPv4-compatible ::a.b.c.d (deprecated), SIIT ::ffff:0:a.b.c.d,
	// local-use NAT64 64:ff9b:1::/48, unique-local fc00::/7, link-local
	// fe80::/10, site-local fec0::/10 and multicast ff00::/8.
	if (!inV6(groups, [0x2000], 3)) return false;
	// IETF protocol assignments, Teredo 2001::/32 among them, which tunnels
	// through IPv4 addresses carried in the address.
	if (inV6(groups, [0x2001], 23)) return false;
	if (inV6(groups, [0x2001, 0xdb8], 32)) return false; // documentation
	// 6to4 tunnels to the IPv4 address in bits 16-48. Deprecated; no public
	// host needs it, so it is refused whatever IPv4 address it carries.
	if (inV6(groups, [0x2002], 16)) return false;
	if (inV6(groups, [0x3fff], 20)) return false; // documentation (RFC 9637)
	return true;
}

/**
 * Whether `ip` is an address no request of ours may go to. IPv4: private,
 * loopback, link-local, carrier-grade NAT, multicast, reserved, benchmarking
 * or documentation. IPv6: anything outside global unicast, documentation, and
 * the forms that tunnel through IPv4; an IPv4-mapped address, or one under
 * NAT64's well-known prefix, is judged as the IPv4 address it carries.
 * Brackets are allowed ([::1]). A host name (no colon, not a dotted quad)
 * gives false: what it resolves to is checked when a request is sent. Anything
 * else with a colon that is not a plain IPv6 address (one with a zone id among
 * them) gives true.
 */
export function isPrivateIp(ip: string): boolean {
	const raw = ip.toLowerCase().replace(/^\[|\]$/g, "");
	const v4 = ipv4Octets(raw);
	if (v4) return !isPublicV4(v4);
	if (!raw.includes(":")) return false;
	const groups = ipv6Groups(raw);
	return groups === null || !isPublicV6(groups);
}

/**
 * The parsed URL when it is http(s) and names no private or local host;
 * PublicUrlRefused otherwise. Reads the URL only: what a host name resolves
 * to is checked when a request is sent (requestPublicUrl).
 */
export function assertPublicHttpUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new PublicUrlRefused("invalid", "Not a valid URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new PublicUrlRefused("not-http", "Feed URL must be http or https");
	}
	// A fully qualified name ("localhost.") is the same host as the name without the dot.
	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost")) {
		throw new PublicUrlRefused("private", "That host is not allowed");
	}
	if (isPrivateIp(host)) {
		throw new PublicUrlRefused("private", "That host is not allowed");
	}
	return url;
}

/** Every address a host name resolves to. */
type Resolve = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const systemResolve: Resolve = (hostname) => lookup(hostname, { all: true, verbatim: true });

/**
 * The addresses `url`'s host resolves to, when every one is public; a
 * PublicUrlRefused when one is not or the name does not resolve. An IP
 * address is its own answer, checked as it is, with no lookup.
 */
async function checkedAddresses(url: URL, resolve: Resolve = systemResolve): Promise<PinnedAddress[]> {
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const literal = isIP(host);
	if (literal) {
		if (isPrivateIp(host)) throw new PublicUrlRefused("private", "That host is not allowed");
		return [{ address: host, family: literal === 6 ? 6 : 4 }];
	}
	let records: ReadonlyArray<{ address: string; family: number }>;
	try {
		records = await resolve(host);
	} catch {
		throw new PublicUrlRefused("unresolved", "Could not resolve the feed host");
	}
	if (records.length === 0) throw new PublicUrlRefused("unresolved", "Could not resolve the feed host");
	const addresses: PinnedAddress[] = [];
	for (const rec of records) {
		if (isPrivateIp(rec.address)) throw new PublicUrlRefused("private", "That host is not allowed");
		const family = isIP(rec.address);
		if (!family) throw new PublicUrlRefused("unresolved", "Could not resolve the feed host");
		addresses.push({ address: rec.address, family: family === 6 ? 6 : 4 });
	}
	return addresses;
}

/**
 * The parsed URL when it is http(s), names no private host and every address
 * its host resolves to is public; null otherwise. A check only: a fetch made
 * after it looks the host up again and can get another answer. To send the
 * request, use requestPublicUrl, which connects to the addresses checked.
 */
export async function resolvePublicHttpUrl(raw: string): Promise<URL | null> {
	try {
		const url = assertPublicHttpUrl(raw);
		await checkedAddresses(url);
		return url;
	} catch {
		return null;
	}
}

/** What requestPublicUrl sends. */
export interface PublicRequestInit {
	method?: "GET" | "HEAD" | "POST";
	/** Sent over fetch's default headers. Host and Accept-Encoding are not the caller's to set. */
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	/** Covers the lookup, the connection, the answer and the body. Nothing else times the request out. */
	signal?: AbortSignal;
	/** Called when the connection is open and the request goes out. One that fails without it has reached nobody. */
	onOpen?: () => void;
}

/** Stand-ins for the network, for tests. */
export interface PublicRequestDeps {
	/** Every address a host name resolves to. The system resolver (node:dns lookup) by default. */
	lookup?: Resolve;
	/** Opens the socket to the checked addresses. connectPinned (lib/rss/pinned-request.ts) by default. */
	connect?: PinnedConnect;
}

/** `work`, or the signal's reason as soon as it aborts: a DNS lookup cannot be stopped, only no longer waited for. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return work;
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
		if (signal.aborted) stop();
	});
}

/**
 * One request to an address a user supplied, sent only to an address that was
 * checked. The host is resolved once (an IP address is not looked up); if any
 * address it resolves to is private, loopback or link-local, or the URL is not
 * http(s), carries a user name or password, or names a local host, nothing is
 * sent and this throws PublicUrlRefused. Otherwise the socket opens to a
 * checked address, with the Host header and the TLS server name still the
 * URL's host name (lib/rss/pinned-request.ts).
 *
 * A redirect is answered, never followed: a caller that follows one calls this
 * again with the new address, which is checked like the first. The answer is
 * a Response; read its body to the end or cancel it, since an unread body
 * holds its socket open. Failures are fetch's: TypeError "fetch failed", or the
 * signal's reason on an abort. Server only.
 */
export async function requestPublicUrl(
	raw: string | URL,
	init: PublicRequestInit = {},
	deps: PublicRequestDeps = {},
): Promise<Response> {
	init.signal?.throwIfAborted();
	const url = assertPublicHttpUrl(String(raw));
	if (url.username || url.password) {
		throw new PublicUrlRefused("credentials", "A URL with a user name or password is not allowed");
	}
	const addresses = await untilAborted(checkedAddresses(url, deps.lookup), init.signal);
	const tls = url.protocol === "https:";
	return requestPinned(
		url,
		{
			addresses,
			port: url.port ? Number(url.port) : tls ? 443 : 80,
			hostname: url.hostname.replace(/^\[|\]$/g, ""),
			tls,
		},
		init,
		deps.connect,
	);
}

export interface FeedFetchResult {
	status: number;
	body: string;
	finalUrl: string;
	etag: string | null;
	lastModified: string | null;
	contentType: string | null;
}

/**
 * A feed or page at an address a user supplied: each request through
 * requestPublicUrl (checked, and sent to the address checked), redirects
 * followed by hand and each checked again, the body capped at `maxBytes`.
 * `timeoutMs` covers each request, its lookup and its body.
 */
export async function fetchPublicFeed(opts: {
	url: string;
	etag?: string | null;
	lastModified?: string | null;
	timeoutMs?: number;
	maxBytes?: number;
	maxRedirects?: number;
	/** Stand-ins for the resolver and the socket. Tests only. */
	net?: PublicRequestDeps;
}): Promise<FeedFetchResult> {
	const maxBytes = opts.maxBytes ?? PUBLIC_DOC_MAX_BYTES;
	const timeoutMs = opts.timeoutMs ?? 15_000;
	const maxRedirects = opts.maxRedirects ?? 5;

	let current = assertPublicHttpUrl(opts.url);
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const headers: Record<string, string> = {
				Accept:
					"application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5",
				"User-Agent": "ExtensibleContentRSS/1.0",
			};
			if (opts.etag) headers["If-None-Match"] = opts.etag;
			if (opts.lastModified) headers["If-Modified-Since"] = opts.lastModified;
			const res = await requestPublicUrl(
				current,
				{ method: "GET", signal: controller.signal, headers },
				opts.net,
			);
			if ([301, 302, 303, 307, 308].includes(res.status)) {
				// A body left unread would hold its socket open.
				await res.body?.cancel().catch(() => {});
				const loc = res.headers.get("location");
				if (!loc) throw new RssFetchError("Feed redirected without a location");
				current = new URL(loc, current);
				continue;
			}
			if (res.status === 304) {
				return {
					status: 304,
					body: "",
					finalUrl: current.toString(),
					etag: res.headers.get("etag"),
					lastModified: res.headers.get("last-modified"),
					contentType: res.headers.get("content-type"),
				};
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				throw new RssFetchError(
					`Feed returned HTTP ${res.status}`,
					res.status >= 400 && res.status < 600 ? res.status : 502,
				);
			}
			const buf = await readCapped(res, maxBytes);
			return {
				status: res.status,
				body: buf,
				finalUrl: current.toString(),
				etag: res.headers.get("etag"),
				lastModified: res.headers.get("last-modified"),
				contentType: res.headers.get("content-type"),
			};
		} catch (e) {
			if (e instanceof RssFetchError) throw e;
			if (e instanceof Error && e.name === "AbortError") {
				throw new RssFetchError("Feed request timed out", 504);
			}
			throw new RssFetchError(
				e instanceof Error ? e.message : "Failed to fetch the feed",
				502,
			);
		} finally {
			clearTimeout(timer);
		}
	}
	throw new RssFetchError("Too many redirects");
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
	const len = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(len) && len > maxBytes) {
		await res.body?.cancel().catch(() => {});
		throw new RssFetchError(feedTooLargeMessage(maxBytes));
	}
	if (!res.body) return await res.text();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			try {
				await reader.cancel();
			} catch {
				// ignore
			}
			throw new RssFetchError(feedTooLargeMessage(maxBytes));
		}
		chunks.push(value);
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		merged.set(c, offset);
		offset += c.byteLength;
	}
	return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}
