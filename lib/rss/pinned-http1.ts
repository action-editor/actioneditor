/**
 * One HTTP/1.1 request over a socket that is already open, answered as a
 * `Response`: the request half of lib/rss/pinned-request.ts for a runtime
 * whose node:http cannot be handed a socket (Cloudflare Workers: its
 * `createConnection` and `lookup` options are "not implemented").
 *
 * The socket is a pair of web streams ({@link ByteDuplex}), so the same code
 * runs over `cloudflare:sockets` on Workers and over a node:net socket in a
 * test. Whoever opens the socket decides where it goes; nothing here looks a
 * name up or opens a connection.
 *
 * What a request is, is what pinned-request.ts says of its own: one request
 * (a redirect is answered, not followed), `Connection: close` on a socket of
 * its own, fetch's default headers with `Accept-Encoding: identity`, a body
 * decoded if the server compressed it anyway, a `Response` as soon as the
 * status and headers are in, and fetch's failures (TypeError "fetch failed"
 * with the cause, the signal's reason on an abort, "terminated" for a body
 * that breaks off).
 */

import type { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate, constants as zlib } from "node:zlib";

/** An open socket as web streams. */
export interface ByteDuplex {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	/** Closes the socket both ways. Called once the answer is read, cancelled or failed; may be called twice. */
	close(): void;
}

/** What a request sends. The same fields as PinnedRequestInit (lib/rss/pinned-request.ts). */
export interface Http1RequestInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	signal?: AbortSignal;
	onOpen?: () => void;
}

/** The headers fetch sends when not told otherwise (Node 22 and 24). */
export const FETCH_DEFAULTS: Record<string, string> = {
	accept: "*/*",
	"accept-language": "*",
	"sec-fetch-mode": "cors",
	"user-agent": "node",
};

/** Answers that have no body, as fetch reads them (101 and 103 never reach a response here). */
export const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** The status line and headers together may be this long, as node:http allows by default. */
const MAX_HEAD_BYTES = 16 * 1024;

/** Methods node:http sends without a Content-Length when there is no body. */
const NO_BODY_METHODS = new Set(["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);

/** The status text, when Response accepts it (a reason phrase is latin-1 text without controls). */
export function reasonPhrase(text: string | undefined): string {
	if (!text) return "";
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c !== 9 && (c < 0x20 || c === 0x7f || c > 0xff)) return "";
	}
	return text;
}

const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();

function latin1(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
	return out;
}

function joined(a: Uint8Array, b: Uint8Array): Uint8Array {
	if (a.length === 0) return b;
	if (b.length === 0) return a;
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

/** Where `\r\n` starts in `bytes` at or after `from`, or -1. */
function crlf(bytes: Uint8Array, from = 0): number {
	for (let i = from; i + 1 < bytes.length; i++) {
		if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
	}
	return -1;
}

/** The socket's bytes with what was read ahead kept for the next reader. */
class Incoming {
	private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
	/** Read from the socket and not yet used. */
	pending: Uint8Array = EMPTY;
	ended = false;

	constructor(readable: ReadableStream<Uint8Array>) {
		this.reader = readable.getReader();
	}

	/** Reads once more into `pending`. False at the end of the socket. */
	async more(): Promise<boolean> {
		if (this.ended) return false;
		const { done, value } = await this.reader.read();
		if (done) {
			this.ended = true;
			return false;
		}
		if (value?.byteLength) this.pending = joined(this.pending, value);
		return true;
	}

	/** The next line without its `\r\n`, or null when the socket ends first. */
	async line(maxBytes: number): Promise<string | null> {
		let searched = 0;
		for (;;) {
			const at = crlf(this.pending, Math.max(0, searched - 1));
			if (at >= 0) {
				const text = latin1(this.pending.subarray(0, at));
				this.pending = this.pending.subarray(at + 2);
				return text;
			}
			if (this.pending.length > maxBytes) throw new Error("a line of the answer is too long");
			searched = this.pending.length;
			if (!(await this.more())) return null;
		}
	}

	/** Up to `max` bytes, at least one; null at the end of the socket. */
	async some(max: number): Promise<Uint8Array | null> {
		while (this.pending.length === 0) {
			if (!(await this.more())) return null;
		}
		const out = this.pending.subarray(0, max);
		this.pending = this.pending.subarray(out.length);
		return out;
	}

	cancel(): void {
		this.ended = true;
		this.reader.cancel().catch(() => {});
	}
}

interface Head {
	status: number;
	statusText: string;
	/** Name and value pairs in the order sent. */
	raw: Array<[string, string]>;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The status line and headers. Interim answers (100, 102, 103) are read past. */
async function readHead(incoming: Incoming): Promise<Head> {
	for (;;) {
		let budget = MAX_HEAD_BYTES;
		const statusLine = await incoming.line(budget);
		if (statusLine === null) throw new Error("the connection closed with no answer");
		budget -= statusLine.length + 2;
		const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
		if (!m) throw new Error("the answer is not HTTP/1.1");
		const status = Number(m[1]);
		const raw: Array<[string, string]> = [];
		for (;;) {
			if (budget <= 0) throw new Error("the answer's headers are too large");
			const line = await incoming.line(budget);
			if (line === null) throw new Error("the connection closed inside the answer's headers");
			budget -= line.length + 2;
			if (line === "") break;
			const colon = line.indexOf(":");
			const name = colon > 0 ? line.slice(0, colon) : "";
			// A header with no name, or one that continues the line before it
			// (obsolete folding), is not one a client may guess at.
			if (!TOKEN.test(name)) throw new Error("the answer has a header that is not valid");
			raw.push([name, line.slice(colon + 1).trim()]);
		}
		if (status === 101) throw new Error("the connection closed with no answer");
		if (status >= 100 && status < 200) continue;
		return { status, statusText: m[2] ?? "", raw };
	}
}

function headerValues(head: Head, name: string): string[] {
	return head.raw.filter(([n]) => n.toLowerCase() === name).map(([, v]) => v);
}

/** The next piece of the body, or null when it has ended. Throws when it breaks off. */
type NextChunk = () => Promise<Uint8Array | null>;

const CUT_SHORT = "the connection closed before the body ended";

function bodyChunks(incoming: Incoming, head: Head): NextChunk {
	const codings = headerValues(head, "transfer-encoding")
		.join(",")
		.toLowerCase()
		.split(",")
		.map((c) => c.trim())
		.filter(Boolean);
	if (codings.length > 0) {
		if (codings[codings.length - 1] !== "chunked" || codings.length > 1) {
			throw new Error("the answer's transfer encoding is not one a client reads");
		}
		return chunkedBody(incoming);
	}
	const lengths = [...new Set(headerValues(head, "content-length").flatMap((v) => v.split(",").map((s) => s.trim())))];
	if (lengths.length > 1 || (lengths.length === 1 && !/^\d+$/.test(lengths[0]))) {
		throw new Error("the answer's Content-Length is not valid");
	}
	if (lengths.length === 1) {
		let left = Number(lengths[0]);
		return async () => {
			if (left === 0) return null;
			const chunk = await incoming.some(left);
			if (chunk === null) throw new Error(CUT_SHORT);
			left -= chunk.length;
			return chunk;
		};
	}
	// Neither: the body is everything until the server closes.
	return () => incoming.some(Number.MAX_SAFE_INTEGER);
}

function chunkedBody(incoming: Incoming): NextChunk {
	let left = 0;
	let first = true;
	let ended = false;
	return async () => {
		if (ended) return null;
		if (left === 0) {
			if (!first) {
				// The `\r\n` after a chunk's bytes.
				const after = await incoming.line(2);
				if (after === null) throw new Error(CUT_SHORT);
				if (after !== "") throw new Error("the answer's chunked body is not valid");
			}
			first = false;
			const sizeLine = await incoming.line(MAX_HEAD_BYTES);
			if (sizeLine === null) throw new Error(CUT_SHORT);
			const size = /^([0-9a-fA-F]{1,13})\s*(?:;.*)?$/.exec(sizeLine);
			if (!size) throw new Error("the answer's chunked body is not valid");
			left = Number.parseInt(size[1], 16);
			if (left === 0) {
				// Trailers, to the empty line. A server that closes instead has still sent the whole body.
				let budget = MAX_HEAD_BYTES;
				for (;;) {
					const trailer = await incoming.line(budget);
					if (trailer === null || trailer === "") break;
					budget -= trailer.length + 2;
					if (budget <= 0) throw new Error("the answer's trailers are too large");
				}
				ended = true;
				return null;
			}
		}
		const chunk = await incoming.some(left);
		if (chunk === null) throw new Error(CUT_SHORT);
		left -= chunk.length;
		return chunk;
	};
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
 * `next` with the answer's content encoding taken off. The request asked for
 * no encoding; a server that encodes anyway is decoded, last encoding first,
 * as fetch does. An encoding fetch does not decode either leaves the bytes as
 * sent.
 */
function decoded(next: NextChunk, head: Head): NextChunk {
	const codings = headerValues(head, "content-encoding")
		.join(",")
		.toLowerCase()
		.split(",")
		.map((c) => c.trim())
		.filter((c) => c && c !== "identity");
	if (codings.length === 0) return next;
	const makers: Array<() => Transform> = [];
	for (const coding of codings.reverse()) {
		const make = DECODERS.get(coding);
		if (!make) return next;
		makers.push(make);
	}
	const decoders = makers.map((make) => make());
	const first = decoders[0];
	const last = decoders[decoders.length - 1];
	const out: Uint8Array[] = [];
	let finished = false;
	let failure: unknown;
	let wake: (() => void) | null = null;
	const woken = () => {
		wake?.();
		wake = null;
	};
	for (let i = 0; i < decoders.length; i++) {
		decoders[i].on("error", (err) => {
			failure ??= err;
			for (const d of decoders) d.destroy();
			woken();
		});
		if (i + 1 < decoders.length) decoders[i].pipe(decoders[i + 1]);
	}
	last.on("data", (chunk: Buffer) => {
		// A copy: zlib reuses the memory behind a chunk it has handed over.
		out.push(new Uint8Array(chunk));
		woken();
	});
	last.on("end", () => {
		finished = true;
		woken();
	});
	let inputEnded = false;
	return async () => {
		for (;;) {
			const ready = out.shift();
			if (ready) return ready;
			if (failure !== undefined) throw failure;
			if (finished) return null;
			if (inputEnded) {
				// Everything is written: wait for the decoders to finish.
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
				continue;
			}
			const chunk = await next();
			if (chunk === null) {
				inputEnded = true;
				first.end();
				continue;
			}
			await new Promise<void>((resolve) => {
				first.write(chunk, () => resolve());
				// A decoder that fails calls back with nothing more to say.
				wake = resolve;
			});
		}
	};
}

/**
 * Sends one request for `url` on the socket `open` gives and answers its
 * Response once the status and headers are in. `open` is called once and
 * decides where the socket goes; it gets the request's signal and may reject.
 */
export function requestOverDuplex(
	url: URL,
	open: (signal: AbortSignal | undefined) => Promise<ByteDuplex>,
	init: Http1RequestInit = {},
): Promise<Response> {
	const { signal } = init;
	if (signal?.aborted) return Promise.reject(signal.reason);
	const method = (init.method ?? "GET").toUpperCase();
	const headers: Record<string, string> = { ...FETCH_DEFAULTS };
	for (const [name, value] of Object.entries(init.headers ?? {})) headers[name.toLowerCase()] = value;
	// The URL's own host (port and brackets as fetch sends them), whatever socket carries it.
	headers.host = url.host;
	headers["accept-encoding"] = "identity";
	headers.connection = "close";
	const payload = typeof init.body === "string" ? encoder.encode(init.body) : (init.body ?? EMPTY);
	delete headers["transfer-encoding"];
	if (payload.length > 0 || !NO_BODY_METHODS.has(method)) headers["content-length"] = String(payload.length);
	else delete headers["content-length"];

	return new Promise<Response>((resolve, reject) => {
		let settled = false;
		let duplex: ByteDuplex | null = null;
		let incoming: Incoming | null = null;
		let breakBody: ((reason: unknown) => void) | null = null;
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			signal?.removeEventListener("abort", onAbort);
			incoming?.cancel();
			try {
				duplex?.close();
			} catch {
				// Already closed.
			}
		};
		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			close();
			reject(new TypeError("fetch failed", { cause: err }));
		};
		function onAbort() {
			const reason = signal?.reason;
			if (!settled) {
				settled = true;
				reject(reason);
			}
			breakBody?.(reason);
			close();
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		const run = async () => {
			for (const [name, value] of Object.entries(headers)) {
				if (!TOKEN.test(name) || /[\r\n\0]/.test(value)) throw new TypeError(`header ${name} is not valid`);
			}
			// Origin form, as node:http sends it; a control or a space cannot be in a URL's path.
			const path = `${url.pathname}${url.search}`;
			if (!TOKEN.test(method) || /[\s\0]/.test(path)) throw new TypeError("the request line is not valid");
			duplex = await open(signal);
			if (closed) {
				// Aborted while the socket was opening.
				duplex.close();
				return;
			}
			init.onOpen?.();
			let headText = `${method} ${path} HTTP/1.1\r\n`;
			for (const [name, value] of Object.entries(headers)) headText += `${name}: ${value}\r\n`;
			headText += "\r\n";
			const writer = duplex.writable.getWriter();
			// A server may answer and close before it has read the whole request:
			// what counts is the answer, so a failed write only fails the request
			// when no answer comes.
			let sendError: unknown;
			writer.write(joined(encoder.encode(headText), payload)).catch((err: unknown) => {
				sendError = err;
			});
			incoming = new Incoming(duplex.readable);
			let head: Head;
			try {
				head = await readHead(incoming);
			} catch (err) {
				throw sendError ?? err;
			}
			writer.releaseLock();
			if (settled) return;
			const { status } = head;
			if (status < 200 || status > 599) throw new Error(`status ${status} is not an HTTP status`);
			const answerHeaders = new Headers();
			for (const [name, value] of head.raw) {
				try {
					answerHeaders.append(name, value);
				} catch {
					// A header Headers will not hold is left out.
				}
			}
			let body: ReadableStream<Uint8Array> | null = null;
			if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
				close();
			} else {
				const next = decoded(bodyChunks(incoming, head), head);
				let open = true;
				let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
				const finish = (err?: unknown) => {
					if (!open) return;
					open = false;
					if (err === undefined) controller?.close();
					else controller?.error(err);
					close();
				};
				breakBody = (reason) => finish(reason);
				body = new ReadableStream<Uint8Array>(
					{
						start(c) {
							controller = c;
						},
						async pull(c) {
							try {
								const chunk = await next();
								if (!open) return;
								if (chunk === null) finish();
								else c.enqueue(chunk);
							} catch (err) {
								// A body that breaks off fails as fetch's does.
								finish(new TypeError("terminated", { cause: err }));
							}
						},
						cancel() {
							open = false;
							close();
						},
					},
					{ highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength },
				);
			}
			const answer = new Response(body, {
				status,
				statusText: reasonPhrase(head.statusText),
				headers: answerHeaders,
			});
			// A built Response has no URL of its own; fetch's says where it was
			// asked, without the fragment.
			const asked = new URL(url.href);
			asked.hash = "";
			Object.defineProperty(answer, "url", { value: asked.href });
			if (settled) {
				close();
				return;
			}
			settled = true;
			resolve(answer);
		};
		run().catch(fail);
	});
}
