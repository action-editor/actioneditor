/**
 * One HTTP(S) request sent to addresses chosen before it, not to whatever its
 * host name resolves to when the socket opens.
 *
 * fetch looks the host up itself, so an address checked before a fetch and
 * the one the fetch connects to come from two lookups: a name that answers a
 * public address to the check and a private one a moment later gets through
 * (DNS rebinding). Here the socket opens only to the addresses given, while
 * the Host header and, for https, the TLS server name and the certificate
 * check stay the URL's own host name.
 *
 * Call requestPublicUrl (lib/rss/public-url.ts), which checks the addresses
 * and then calls this. A request here:
 * - is one request: a redirect is answered, not followed (the caller follows
 *   it and checks the new address first);
 * - has no agent: its own socket, closed after the answer (`Connection:
 *   close`), so no socket is kept for another request;
 * - sends the headers fetch sends by default, except `Accept-Encoding:
 *   identity`, so a body is the file's own bytes; a server that compresses
 *   anyway (gzip, deflate, br) is decoded, as fetch would;
 * - answers a `Response` once the status and headers are in. Read its body to
 *   the end or cancel it: an unread body holds its socket open;
 * - fails as fetch fails: TypeError "fetch failed" with the cause, the
 *   signal's reason on an abort, and "terminated" for a body that breaks off.
 *
 * Nothing here times out by itself: pass a signal, which covers the
 * connection, the answer and the body. Server only.
 *
 * Two runtimes. On Node the request is node:http on a node:net / node:tls
 * socket (this file). On Cloudflare Workers node:http cannot be given a
 * socket, so the request is written here over `cloudflare:sockets`
 * (lib/rss/pinned-socket-workers.ts opens it to the checked address,
 * lib/rss/pinned-http1.ts speaks HTTP/1.1 on it). Where that runtime cannot
 * keep the pin (see pinned-socket-workers.ts), the request fails; it is never
 * sent to an address that was not checked.
 */

import { type ClientRequest, type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction, connect as netConnect } from "node:net";
import { type Duplex, pipeline, type Readable, type Transform } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate, constants as zlib } from "node:zlib";
import { isWorkersRuntime } from "../build/runtime";
import { FETCH_DEFAULTS, NULL_BODY_STATUSES, reasonPhrase, requestOverDuplex } from "./pinned-http1";

/** An address a request may connect to: one already checked. */
export interface PinnedAddress {
	address: string;
	family: 4 | 6;
}

/** Where a request's socket goes. */
export interface PinnedTarget {
	/** The checked addresses: the socket opens to one of these and to nothing else. */
	addresses: PinnedAddress[];
	port: number;
	/** The URL's host name without IPv6 brackets: the TLS server name, unless it is an address. */
	hostname: string;
	/** https: the socket is TLS, its certificate checked against `hostname`. */
	tls: boolean;
}

/** Opens a request's socket. {@link connectPinned} unless a test gives its own. */
export type PinnedConnect = (target: PinnedTarget) => Duplex;

/**
 * The socket for `target`. net and tls get the host name with a lookup that
 * answers the checked addresses, so no DNS query is made here. With more than
 * one address Node tries them in turn, IPv6 and IPv4 by turns, as it does for
 * fetch.
 */
export function connectPinned(target: PinnedTarget): Duplex {
	const lookup = pinnedLookup(target.addresses);
	if (!target.tls) return netConnect({ host: target.hostname, port: target.port, lookup });
	return tlsConnect({
		host: target.hostname,
		port: target.port,
		lookup,
		// Node sends no server name unless given one, and an address is never one (RFC 6066).
		servername: isIP(target.hostname) ? undefined : target.hostname,
	});
}

/** A lookup that answers `addresses` and asks no resolver. */
function pinnedLookup(addresses: PinnedAddress[]): LookupFunction {
	return (_hostname, options, callback) => {
		const family = options.family === 4 || options.family === "IPv4" ? 4 : options.family === 6 || options.family === "IPv6" ? 6 : 0;
		const usable = family ? addresses.filter((a) => a.family === family) : addresses;
		// Called back later, as dns.lookup always is.
		process.nextTick(() => {
			if (usable.length === 0) {
				callback(Object.assign(new Error("no checked address of the family asked for"), { code: "ENOTFOUND" }), "");
			} else if (options.all) {
				callback(
					null,
					usable.map(({ address, family }) => ({ address, family })),
				);
			} else {
				callback(null, usable[0].address, usable[0].family);
			}
		});
	};
}

/** What {@link requestPinned} sends. */
export interface PinnedRequestInit {
	method?: string;
	/** Sent over fetch's defaults. Host and Accept-Encoding are always set here. */
	headers?: Record<string, string>;
	/**
	 * A stream is sent as it is read (a file from the disk); give its
	 * `content-length` in `headers`, or it goes out chunked.
	 */
	body?: string | Uint8Array | Readable;
	signal?: AbortSignal;
	/** Called when the connection is open and the request goes out. One that fails without it has reached nobody. */
	onOpen?: () => void;
}

async function bodyInMemory(body: PinnedRequestInit["body"]): Promise<string | Uint8Array | undefined> {
	if (!body || typeof body === "string" || body instanceof Uint8Array) return body;
	const chunks: Uint8Array[] = [];
	for await (const chunk of body) chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : (chunk as Uint8Array));
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out;
}

/**
 * Sends one request for `url` on a socket from `connect(target)` and answers
 * its Response once the status and headers are in. The caller has checked
 * `target.addresses`; nothing here looks anything up.
 */
export function requestPinned(
	url: URL,
	target: PinnedTarget,
	init: PinnedRequestInit = {},
	connect?: PinnedConnect,
): Promise<Response> {
	const { signal } = init;
	if (signal?.aborted) return Promise.reject(signal.reason);
	// Workers: node:http there takes no socket (it refuses createConnection),
	// so the request goes over a socket of the runtime's own kind.
	if (!connect && isWorkersRuntime()) {
		// That path sends a body whole: a stream is read into memory first.
		return bodyInMemory(init.body).then((body) =>
			requestOverDuplex(
				url,
				async (abort) => {
					const { openPinnedOnWorkers } = await import("./pinned-socket-workers");
					return openPinnedOnWorkers(target, abort);
				},
				{ ...init, body },
			),
		);
	}
	const open = connect ?? connectPinned;
	const method = (init.method ?? "GET").toUpperCase();
	const headers: Record<string, string> = { ...FETCH_DEFAULTS };
	for (const [name, value] of Object.entries(init.headers ?? {})) headers[name.toLowerCase()] = value;
	// The URL's own host (port and brackets as fetch sends them), whatever socket carries it.
	headers.host = url.host;
	headers["accept-encoding"] = "identity";

	return new Promise<Response>((resolve, reject) => {
		let settled = false;
		let breakBody: ((reason: unknown) => void) | null = null;
		const release = () => signal?.removeEventListener("abort", onAbort);
		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			release();
			reject(new TypeError("fetch failed", { cause: err }));
		};

		let req: ClientRequest;
		try {
			req = (target.tls ? httpsRequest : httpRequest)({
				method,
				host: target.hostname,
				port: target.port,
				path: `${url.pathname}${url.search}`,
				headers,
				// No agent: a socket of its own, closed after the answer.
				createConnection: () => {
					const socket = open(target);
					// A TLS socket is open once the server's certificate has been checked.
					if (init.onOpen) socket.once("encrypted" in socket ? "secureConnect" : "connect", init.onOpen);
					return socket;
				},
			});
		} catch (err) {
			fail(err);
			return;
		}

		function onAbort() {
			const reason = signal?.reason;
			if (!settled) {
				settled = true;
				reject(reason);
			}
			breakBody?.(reason);
			req.destroy();
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		// Kept for the request's whole life: a socket error after the answer
		// reaches the body too, and an 'error' with no listener would throw.
		req.on("error", fail);
		// A socket that closes before an answer Node hands on (a 101 to a plain
		// request is one) fails the request instead of leaving it waiting.
		req.on("close", () => fail(new Error("the connection closed with no answer")));
		req.on("response", (res) => {
			if (settled) {
				res.destroy();
				return;
			}
			const status = res.statusCode ?? 0;
			if (status < 200 || status > 599) {
				res.destroy();
				req.destroy();
				fail(new Error(`status ${status} is not an HTTP status`));
				return;
			}
			const answerHeaders = new Headers();
			for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
				try {
					answerHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
				} catch {
					// A header Headers will not hold is left out.
				}
			}
			let body: ReadableStream<Uint8Array> | null = null;
			if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
				res.on("error", () => {});
				res.resume();
				release();
			} else {
				const stream = bodyOf(res, () => {
					release();
					req.destroy();
				});
				body = stream.body;
				breakBody = stream.fail;
			}
			let answer: Response;
			try {
				answer = new Response(body, { status, statusText: reasonPhrase(res.statusMessage), headers: answerHeaders });
			} catch (err) {
				res.destroy();
				req.destroy();
				fail(err);
				return;
			}
			// A built Response has no URL of its own; fetch's says where it was
			// asked, without the fragment.
			const asked = new URL(url.href);
			asked.hash = "";
			Object.defineProperty(answer, "url", { value: asked.href });
			settled = true;
			resolve(answer);
		});
		const { body } = init;
		if (body && typeof body === "object" && typeof (body as Readable).pipe === "function") {
			// Ends the request when the stream ends; a stream that breaks fails it.
			pipeline(body as Readable, req, (err) => {
				if (err) fail(err);
			});
		} else req.end(body as string | Uint8Array | undefined);
	});
}

/**
 * The answer's body as a web stream that reads only as fast as it is read:
 * the socket is paused while the stream's queue is full. Cancelling it, or the
 * body ending or breaking off, closes the socket (`done`).
 */
function bodyOf(
	res: IncomingMessage,
	done: () => void,
): { body: ReadableStream<Uint8Array>; fail: (reason: unknown) => void } {
	const source = decoded(res);
	let open = true;
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	const finish = (err?: unknown) => {
		if (!open) return;
		open = false;
		if (err === undefined) controller?.close();
		else controller?.error(err);
		source.destroy();
		res.destroy();
		done();
	};
	const body = new ReadableStream<Uint8Array>(
		{
			start(c) {
				controller = c;
				source.on("data", (chunk: Buffer) => {
					if (!open) return;
					c.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
					if ((c.desiredSize ?? 0) <= 0) source.pause();
				});
				source.on("end", () => finish());
				// A body that breaks off fails as fetch's does.
				source.on("error", (err) => finish(new TypeError("terminated", { cause: err })));
				source.on("close", () =>
					finish(new TypeError("terminated", { cause: new Error("the connection closed before the body ended") })),
				);
			},
			pull() {
				source.resume();
			},
			cancel() {
				open = false;
				source.destroy();
				res.destroy();
				done();
			},
		},
		{ highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength },
	);
	return { body, fail: (reason) => finish(reason) };
}

/** Tolerates a stream cut short at its end, as fetch's decoders do. */
const ZLIB_LENIENT = { flush: zlib.Z_SYNC_FLUSH, finishFlush: zlib.Z_SYNC_FLUSH };

const DECODERS = new Map<string, () => Transform>([
	["gzip", () => createGunzip(ZLIB_LENIENT)],
	["x-gzip", () => createGunzip(ZLIB_LENIENT)],
	["deflate", () => createInflate(ZLIB_LENIENT)],
	[
		"br",
		() => createBrotliDecompress({ flush: zlib.BROTLI_OPERATION_FLUSH, finishFlush: zlib.BROTLI_OPERATION_FLUSH }),
	],
]);

/**
 * The body's bytes as the file has them. The request asked for no encoding;
 * a server that encodes anyway is decoded, last encoding first, as fetch does.
 * An encoding fetch does not decode either leaves the bytes as sent.
 */
function decoded(res: IncomingMessage): Readable {
	const codings = (res.headers["content-encoding"] ?? "")
		.toLowerCase()
		.split(",")
		.map((c) => c.trim())
		.filter((c) => c && c !== "identity");
	if (codings.length === 0) return res;
	const makers: Array<() => Transform> = [];
	for (const coding of codings.reverse()) {
		const make = DECODERS.get(coding);
		if (!make) return res;
		makers.push(make);
	}
	const decoders = makers.map((make) => make());
	// An error anywhere destroys every stream, the response (and so its socket) included.
	pipeline([res, ...decoders], () => {});
	return decoders[decoders.length - 1];
}
