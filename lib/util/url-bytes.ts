/**
 * A file's bytes, read from its URL into memory, for a copy onto storage.
 *
 * HighLevel's hosted import (`hosted: "true"` with a `fileUrl`) does not copy:
 * it makes a media entry whose address is still the source URL and answers 200
 * with its id (seen on production 2026-11-18, and taken to hold for every
 * source host). So a copy reads the bytes here and uploads them itself
 * (`hosted: "false"`, integrations/highlevel/url-copy.ts), and a file this cannot read is not
 * copied at all.
 *
 * A read takes at most {@link URL_COPY_MAX_BYTES}: an answer whose
 * Content-Length is over that is refused before its body is read, and a body is
 * cancelled once it passes it. A function instance has 2 GB for every request
 * it serves at once (Vercel's Standard size), and an upload holds the file
 * about twice (these bytes and the multipart copy sent on), so a 200 MB file
 * costs about 400 MB. A read gives up after {@link URL_COPY_TIMEOUT_MS}, inside
 * the 300 seconds a function may run, which also leaves time for the upload.
 *
 * The addresses come from users (MCP tools, the editor, catalog
 * pages), so by default only public http(s) addresses are read, through the
 * request RSS feeds use (requestPublicUrl, lib/rss/public-url.ts): a host that
 * resolves to a private, loopback or link-local address is refused, the
 * request goes to the address that was checked (not to a second lookup's
 * answer), and each redirect is checked the same way before it is followed.
 * Server only: that request resolves names with node:dns and opens its own
 * socket.
 */

import { type PublicRequestDeps, PublicUrlRefused, requestPublicUrl } from "@/lib/rss/public-url";
import type { ShareRead } from "@/lib/storage/providers/types";
import { isOwnSupabaseStorageUrl } from "@/lib/storage/urls";

/** The most a copy reads into memory for one file. */
export const URL_COPY_MAX_BYTES = 200 * 1024 * 1024;

/**
 * The most our server reads for a copy into an account's storage
 * (lib/mcp/hosted-import.ts): a file sent with source_upload_url, or one from a
 * folder the person connected. Twice the general cap, so one such copy can hold
 * about 800 MB of an instance's 2 GB while it uploads; HighLevel takes a file
 * up to 500 MB. A person's own computer pulling a file has no cap of ours.
 */
export const SERVER_COPY_MAX_BYTES = 400 * 1024 * 1024;

/** How long a copy that large may take to read, leaving the rest of a 300-second run for the upload. */
export const SERVER_COPY_TIMEOUT_MS = 180_000;

/** How long one read may take, redirects and body included. */
export const URL_COPY_TIMEOUT_MS = 120_000;

/** Redirects followed on a public-only read, each checked again. */
const MAX_REDIRECTS = 5;

const MB = 1024 * 1024;

/**
 * Why a read gave no bytes. `refused`: the address, or one it redirected to,
 * does not resolve to a public http(s) address, or it redirected too often;
 * `unanswered`: the request failed or timed out; `status`: an answer that was
 * not a success; `too-large`: over the cap; `empty`: a success with no bytes.
 */
export type UrlReadFailure = "refused" | "unanswered" | "status" | "too-large" | "empty";

/** A read that gave no bytes. The message names neither the file nor its URL. */
export class UrlReadError extends Error {
	readonly reason: UrlReadFailure;
	/** The status of the last answer, when there was one. */
	readonly status: number | null;
	/** The Content-Length of an answer refused for it, else null. */
	readonly declared: number | null;
	/** What the failed request said, for `unanswered`. */
	readonly detail: string;

	constructor(
		reason: UrlReadFailure,
		message: string,
		extra: { status?: number | null; declared?: number | null; detail?: string } = {},
	) {
		super(message);
		this.name = "UrlReadError";
		this.reason = reason;
		this.status = extra.status ?? null;
		this.declared = extra.declared ?? null;
		this.detail = extra.detail ?? "";
	}
}

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

const tooLarge = (cap: number, declared: number | null) =>
	new UrlReadError(
		"too-large",
		`${declared === null ? "the file is" : `the address answers with ${declared} bytes,`} over the ${cap / MB} MB a copy reads into memory, so it was not copied`,
		{ declared },
	);

/** A body's bytes, refused once they pass `cap`: the rest is not read. */
export async function bytesUpTo(body: ReadableStream<Uint8Array>, cap: number): Promise<ArrayBuffer> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > cap) {
			await reader.cancel().catch(() => {});
			throw tooLarge(cap, null);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes.buffer;
}

export interface UrlBytes {
	bytes: ArrayBuffer;
	/** The answer's Content-Type, or null. */
	contentType: string | null;
}

export interface ReadUrlBytesOptions {
	/** Defaults to {@link URL_COPY_MAX_BYTES}. */
	cap?: number;
	/** Defaults to {@link URL_COPY_TIMEOUT_MS}. */
	timeoutMs?: number;
	/**
	 * False reads the address as given, redirects followed unchecked: only for
	 * an address of our own, such as a ledger row's Supabase URL. Defaults to true.
	 */
	publicOnly?: boolean;
	/** Stand-ins for the resolver and the socket of a public-only read. Tests only. */
	net?: PublicRequestDeps;
}

/** What {@link publicAnswer} sends besides the address. */
interface AnswerInit {
	method?: "GET" | "HEAD" | "POST";
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	/**
	 * Addresses of our own (this install's storage, a link this app signed),
	 * asked as given: such a host may be a private address on a self-hosted
	 * install. Asked again for every redirect, so a hop that leaves them goes
	 * through the public-address check like any other.
	 */
	trusted?: (url: URL) => boolean;
	/** Opens a file address of this site's own where the file is kept: {@link ownFile}, for the server's readers. */
	own?: (url: URL) => Promise<ShareRead | null | undefined>;
}

const REDIRECTS = [301, 302, 303, 307, 308];

/**
 * How to read a file at one of this site's own file addresses from where it is kept
 * (lib/storage/own-file-read.ts), since the live site cannot ask itself for it. undefined: any
 * other address; null: the file can no longer be read. Loaded only for an address that may be one.
 */
async function ownFile(url: URL): Promise<ShareRead | null | undefined> {
	if (!url.pathname.startsWith("/api/")) return undefined;
	const { readOwnFileAddress } = await import("@/lib/storage/own-file-read");
	return readOwnFileAddress(url);
}

/**
 * The answer to `url`, after redirects that each pass the public-address
 * check, every request sent to the address its check passed. A redirect is
 * never followed blind: an address `trusted` takes is asked with fetch and its
 * redirect read by hand; every other one goes through requestPublicUrl. A 303,
 * and a 301 or 302 to a POST, is followed with a GET and no body, as fetch
 * does. An address `own` knows is read from the storage its file is in, and a
 * redirect from there is checked like any other.
 */
async function publicAnswer(
	url: string,
	signal: AbortSignal,
	net: PublicRequestDeps | undefined,
	init: AnswerInit = {},
): Promise<Response> {
	let current = url;
	let method = init.method ?? "GET";
	let body = init.body;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		let parsed: URL | null = null;
		try {
			parsed = new URL(current);
		} catch {
			// requestPublicUrl refuses it below, with its own reason.
		}
		const own =
			!!parsed &&
			!!init.trusted &&
			(parsed.protocol === "https:" || parsed.protocol === "http:") &&
			!parsed.username &&
			!parsed.password &&
			init.trusted(parsed);
		const kept = parsed ? await init.own?.(parsed) : undefined;
		if (kept === null) return new Response(null, { status: 404 });
		let res: Response;
		try {
			if (kept) {
				res = await fetch(kept.url, { method: kept.method ?? "GET", signal, redirect: "manual", headers: { ...init.headers, ...kept.headers } });
			} else {
				res = own
					? await fetch(current, { method, signal, redirect: "manual", ...(init.headers ? { headers: init.headers } : {}), ...(body !== undefined ? { body: body as BodyInit } : {}) })
					: await requestPublicUrl(current, { method, signal, ...(init.headers ? { headers: init.headers } : {}), ...(body !== undefined ? { body } : {}) }, net);
			}
		} catch (err) {
			if (err instanceof PublicUrlRefused) {
				throw new UrlReadError("refused", "the address does not resolve to a public http(s) address, so it was not read");
			}
			throw err;
		}
		const location = REDIRECTS.includes(res.status) ? res.headers.get("location") : null;
		if (!location) return res;
		await res.body?.cancel().catch(() => {});
		try {
			current = new URL(location, kept?.url ?? current).toString();
		} catch {
			throw new UrlReadError("refused", "the address redirected to something that is not a URL, so it was not read");
		}
		if (res.status === 303 || (method === "POST" && (res.status === 301 || res.status === 302))) {
			method = method === "HEAD" ? "HEAD" : "GET";
			body = undefined;
		}
	}
	throw new UrlReadError("refused", `the address redirected more than ${MAX_REDIRECTS} times, so it was not read`);
}

/** What {@link publicFetch} takes: a request with no stream for a body. */
export interface PublicFetchInit {
	method?: "GET" | "HEAD" | "POST";
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	signal?: AbortSignal;
	/** Defaults to 30 seconds, when no `signal` is given. */
	timeoutMs?: number;
	/** As {@link AnswerInit.trusted}. */
	trusted?: (url: URL) => boolean;
	/** Stand-ins for the resolver and the socket. Tests only. */
	net?: PublicRequestDeps;
}

/**
 * fetch for an address someone else chose (a user, a database row, a machine
 * of theirs), when the answer is read by the caller and not into memory here:
 * public http(s) addresses only, each redirect checked before it is followed,
 * every request sent to the address its check passed. An address that is
 * refused throws a {@link UrlReadError} (`refused`) and nothing is sent to it;
 * other failures are fetch's. The caller caps what it reads of the body
 * ({@link bytesUpTo}) and reads it to the end or cancels it.
 */
export async function publicFetch(url: string, init: PublicFetchInit = {}): Promise<Response> {
	const signal = init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 30_000);
	return publicAnswer(url, signal, init.net, {
		method: init.method,
		headers: init.headers,
		body: init.body,
		trusted: init.trusted,
	});
}

/**
 * The bytes at `url`, or a {@link UrlReadError}: over the cap, not public, no
 * answer, an answer that is not a success, or no bytes at all. At most `cap`
 * bytes are read.
 */
export async function readUrlBytes(url: string, opts: ReadUrlBytesOptions = {}): Promise<UrlBytes> {
	const cap = opts.cap ?? URL_COPY_MAX_BYTES;
	const signal = AbortSignal.timeout(opts.timeoutMs ?? URL_COPY_TIMEOUT_MS);
	let res: Response;
	try {
		res = opts.publicOnly === false ? await fetch(url, { signal }) : await publicAnswer(url, signal, opts.net);
	} catch (err) {
		if (err instanceof UrlReadError) throw err;
		throw new UrlReadError("unanswered", `the address did not answer (${said(err)})`, { detail: said(err) });
	}
	return bytesOfAnswer(res, cap);
}

/** A success's bytes up to `cap`, or the {@link UrlReadError} that says why not. */
async function bytesOfAnswer(res: Response, cap: number): Promise<UrlBytes> {
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		throw new UrlReadError("status", `the address answered ${res.status}`, { status: res.status });
	}
	const declared = Number(res.headers.get("content-length"));
	if (declared > cap) {
		await res.body?.cancel().catch(() => {});
		throw tooLarge(cap, declared);
	}
	let bytes: ArrayBuffer;
	try {
		bytes = res.body ? await bytesUpTo(res.body, cap) : new ArrayBuffer(0);
	} catch (err) {
		if (err instanceof UrlReadError) throw err;
		throw new UrlReadError("unanswered", `the address stopped answering (${said(err)})`, {
			status: res.status,
			detail: said(err),
		});
	}
	if (bytes.byteLength === 0) {
		throw new UrlReadError("empty", "the address answered with no bytes, so there was nothing to copy", {
			status: res.status,
		});
	}
	return { bytes, contentType: res.headers.get("content-type") };
}

/**
 * The bytes at `url` when it, and every address it redirects to, passes
 * `allowed`: for a fixed list of hosts (this install's own storage, a known
 * CDN), which may be a private address on a self-hosted install. Redirects
 * are read by hand, never followed blind. Otherwise as {@link readUrlBytes}.
 */
export async function readAllowedUrlBytes(
	url: string,
	allowed: (url: URL) => boolean,
	opts: { cap?: number; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<UrlBytes> {
	const cap = opts.cap ?? URL_COPY_MAX_BYTES;
	const signal = AbortSignal.timeout(opts.timeoutMs ?? URL_COPY_TIMEOUT_MS);
	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		let parsed: URL;
		try {
			parsed = new URL(current);
		} catch {
			throw new UrlReadError("refused", "the address is not a URL, so it was not read");
		}
		if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || !allowed(parsed)) {
			throw new UrlReadError("refused", "the address is not one this reads, so it was not read");
		}
		let res: Response;
		try {
			res = await fetch(parsed.toString(), { signal, redirect: "manual", ...(opts.headers ? { headers: opts.headers } : {}) });
		} catch (err) {
			throw new UrlReadError("unanswered", `the address did not answer (${said(err)})`, { detail: said(err) });
		}
		const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get("location") : null;
		if (!location) return bytesOfAnswer(res, cap);
		await res.body?.cancel().catch(() => {});
		current = new URL(location, current).toString();
	}
	throw new UrlReadError("refused", `the address redirected more than ${MAX_REDIRECTS} times, so it was not read`);
}

/**
 * The bytes of a file a user named by URL: read from this install's own
 * Supabase storage when it is there (which a self-hosted install may serve
 * from a private address), or from the storage a file address of this site's
 * own names, else through the public-only read.
 */
export async function readStoredOrPublicUrlBytes(url: string, opts: { cap?: number; timeoutMs?: number; net?: PublicRequestDeps } = {}): Promise<UrlBytes> {
	if (isOwnSupabaseStorageUrl(url)) {
		return readAllowedUrlBytes(url, (u) => isOwnSupabaseStorageUrl(u.toString()), opts);
	}
	return readTrustedOrPublicUrlBytes(url, () => false, opts);
}

/**
 * The bytes of a file at an address someone else chose, where some addresses
 * are our own (`trusted`: this install's storage, a link this app signed) and
 * may answer from a private address or redirect to a provider. Every hop is
 * judged by itself: one `trusted` takes is asked as given, its redirect read
 * by hand; any other goes through the public-only read. So a trusted address
 * cannot be used to reach a private one by a redirect. A file address of this
 * site's own is read from the storage it is in. Otherwise as
 * {@link readUrlBytes}.
 */
export async function readTrustedOrPublicUrlBytes(
	url: string,
	trusted: (url: URL) => boolean,
	opts: { cap?: number; timeoutMs?: number; net?: PublicRequestDeps } = {},
): Promise<UrlBytes> {
	const cap = opts.cap ?? URL_COPY_MAX_BYTES;
	const signal = AbortSignal.timeout(opts.timeoutMs ?? URL_COPY_TIMEOUT_MS);
	let res: Response;
	try {
		res = await publicAnswer(url, signal, opts.net, { trusted, own: ownFile });
	} catch (err) {
		if (err instanceof UrlReadError) throw err;
		throw new UrlReadError("unanswered", `the address did not answer (${said(err)})`, { detail: said(err) });
	}
	return bytesOfAnswer(res, cap);
}

/** Some bytes of a file at a URL, and the whole file's size. */
export interface UrlRange {
	bytes: ArrayBuffer;
	/** The size of the whole file, from the answer's Content-Range (or Content-Length when it sent all of it). */
	total: number;
}

/**
 * Bytes `start` to `end` (inclusive) of the file at a public `url`, through the
 * same checks as {@link readUrlBytes}. An answer that sends the whole file is
 * taken only when the whole file is that range or smaller; a host that
 * ignores ranges on a bigger file is a `status` failure, so nothing past the
 * range is read. Never more than `end - start + 1` bytes.
 */
export async function readUrlRange(
	url: string,
	start: number,
	end: number,
	opts: { timeoutMs?: number; net?: PublicRequestDeps } = {},
): Promise<UrlRange> {
	const want = end - start + 1;
	if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || want <= 0) {
		throw new UrlReadError("status", "the range asked for is not a range of bytes");
	}
	const signal = AbortSignal.timeout(opts.timeoutMs ?? URL_COPY_TIMEOUT_MS);
	let res: Response;
	try {
		res = await publicAnswer(url, signal, opts.net, { headers: { Range: `bytes=${start}-${end}` } });
	} catch (err) {
		if (err instanceof UrlReadError) throw err;
		throw new UrlReadError("unanswered", `the address did not answer (${said(err)})`, { detail: said(err) });
	}
	let total: number;
	if (res.status === 206) {
		const m = /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(res.headers.get("content-range") ?? "");
		if (!m || Number(m[1]) !== start) {
			await res.body?.cancel().catch(() => {});
			throw new UrlReadError("status", "the address answered a range other than the one asked for", { status: 206 });
		}
		total = Number(m[3]);
	} else if (res.ok && start === 0) {
		const declared = Number(res.headers.get("content-length"));
		if (!(declared > 0) || declared > want) {
			await res.body?.cancel().catch(() => {});
			throw new UrlReadError("status", "the address does not answer byte ranges", { status: res.status });
		}
		total = declared;
	} else {
		await res.body?.cancel().catch(() => {});
		throw new UrlReadError("status", `the address answered ${res.status} to a byte range`, { status: res.status });
	}
	let bytes: ArrayBuffer;
	try {
		bytes = res.body ? await bytesUpTo(res.body, want) : new ArrayBuffer(0);
	} catch (err) {
		if (err instanceof UrlReadError) throw err;
		throw new UrlReadError("unanswered", `the address stopped answering (${said(err)})`, { status: res.status, detail: said(err) });
	}
	const expected = Math.min(want, total - start);
	if (bytes.byteLength !== expected) {
		throw new UrlReadError("status", "the address sent a different number of bytes than its range says", { status: res.status });
	}
	return { bytes, total };
}
