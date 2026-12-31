/**
 * The pinned request on Cloudflare Workers, checked under Node.
 *
 * On Workers node:http cannot be handed a socket, so a pinned request is
 * written by lib/rss/pinned-http1.ts over the socket
 * lib/rss/pinned-socket-workers.ts opens. Here:
 * - the HTTP/1.1 half runs over a node:net socket against a local server, and
 *   each answer is compared with the one the Node path (requestPinned on
 *   node:http) gives for the same request;
 * - the socket half runs against a stand-in for `cloudflare:sockets`, which
 *   records where it was asked to connect: only ever a checked address.
 *
 * The real runtime is exercised apart (a worker run in workerd); this file is
 * what runs in CI.
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, createServer as createNetServer, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { after, before, describe, test } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { type ByteDuplex, requestOverDuplex } from "../lib/rss/pinned-http1";
import { type PinnedTarget, requestPinned } from "../lib/rss/pinned-request";
import { openPinnedOnWorkers, PinnedTlsUnavailable } from "../lib/rss/pinned-socket-workers";

/** A node:net socket as the pair of web streams a Workers socket is. */
function duplexTo(port: number): Promise<ByteDuplex> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: "127.0.0.1", port });
		socket.once("error", reject);
		socket.once("connect", () => {
			socket.off("error", reject);
			socket.on("error", () => {});
			const web = Duplex.toWeb(socket) as unknown as {
				readable: ReadableStream<Uint8Array>;
				writable: WritableStream<Uint8Array>;
			};
			resolve({ readable: web.readable, writable: web.writable, close: () => socket.destroy() });
		});
	});
}

const BIG = "0123456789abcdef".repeat(20_000); // 320 KB: several socket reads

function handle(req: IncomingMessage, res: ServerResponse, body: string) {
	const path = (req.url ?? "").split("?")[0];
	switch (path) {
		case "/length":
			res.writeHead(200, "Fine", { "content-type": "text/plain", "content-length": "5", "x-twice": ["a", "b"] });
			res.end("hello");
			return;
		case "/chunked":
			res.writeHead(200, { "content-type": "text/plain" });
			res.write("one,");
			setTimeout(() => {
				res.write("two,");
				res.end("three");
			}, 5);
			return;
		case "/big":
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(BIG);
			return;
		case "/gzip":
			res.writeHead(200, { "content-encoding": "gzip" });
			res.end(gzipSync(BIG));
			return;
		case "/deflate":
			res.writeHead(200, { "content-encoding": "deflate" });
			res.end(deflateSync("deflated text"));
			return;
		case "/br":
			res.writeHead(200, { "content-encoding": "br" });
			res.end(brotliCompressSync("brotli text"));
			return;
		case "/gzip-then-br":
			res.writeHead(200, { "content-encoding": "gzip, br" });
			res.end(brotliCompressSync(gzipSync("twice encoded")));
			return;
		case "/unknown-coding":
			res.writeHead(200, { "content-encoding": "zstd" });
			res.end("left as sent");
			return;
		case "/redirect":
			res.writeHead(302, { location: "http://elsewhere.example/next" });
			res.end("moved");
			return;
		case "/no-content":
			res.writeHead(204);
			res.end();
			return;
		case "/not-modified":
			res.writeHead(304, { etag: '"v1"' });
			res.end();
			return;
		case "/error":
			res.writeHead(503, { "content-type": "text/plain" });
			res.end("down");
			return;
		case "/echo":
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
			return;
		default:
			res.writeHead(404);
			res.end("no such page");
	}
}

/** Answers written by hand, for what node:http would not send. */
function rawAnswer(path: string): { head: string; next?: (socket: Socket) => void } | null {
	switch (path) {
		case "/until-close":
			return { head: "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nread to the end" };
		case "/cut-length":
			return { head: "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nonly this much" };
		case "/cut-chunked":
			return { head: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n64\r\nshort" };
		case "/interim":
			return {
				head: "HTTP/1.1 103 Early Hints\r\nLink: </a.css>; rel=preload\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
			};
		case "/split-chunks":
			// A chunk size line, a chunk and its CRLF each cut across writes.
			return {
				head: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n",
				next: (socket) => {
					const parts = ["4", "\r\nab", "cd\r", "\n3;ext=1\r\nxyz\r\n", "0\r\nTrailer: t\r\n", "\r\n"];
					let i = 0;
					const step = () => {
						if (i < parts.length) {
							socket.write(parts[i++]);
							setTimeout(step, 3);
						} else socket.end();
					};
					step();
				},
			};
		case "/not-http":
			return { head: "SSH-2.0-OpenSSH_9.6\r\n" };
		case "/huge-head":
			return { head: `HTTP/1.1 200 OK\r\nX-Pad: ${"p".repeat(20_000)}\r\nContent-Length: 0\r\n\r\n` };
		case "/silent":
			return { head: "" };
		case "/slow-body":
			return {
				head: "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nstart",
				next: () => {
					// Never finishes: the test aborts.
				},
			};
		default:
			return null;
	}
}

let httpPort = 0;
let rawPort = 0;
const closers: Array<() => void> = [];
const rawSockets = new Set<Socket>();

before(async () => {
	const http = createHttpServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => handle(req, res, Buffer.concat(chunks).toString("utf8")));
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	httpPort = (http.address() as AddressInfo).port;
	closers.push(() => {
		http.closeAllConnections();
		http.close();
	});

	const raw = createNetServer((socket) => {
		rawSockets.add(socket);
		socket.on("close", () => rawSockets.delete(socket));
		socket.on("error", () => {});
		let seen = "";
		let answered = false;
		socket.on("data", (chunk) => {
			if (answered) return;
			seen += chunk.toString("latin1");
			if (!seen.includes("\r\n\r\n")) return;
			answered = true;
			const answer = rawAnswer(seen.split(" ")[1]?.split("?")[0] ?? "");
			if (!answer) {
				socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
				return;
			}
			if (answer.head) socket.write(answer.head);
			if (answer.next) answer.next(socket);
			else if (answer.head) socket.end();
		});
	});
	await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
	rawPort = (raw.address() as AddressInfo).port;
	closers.push(() => {
		for (const s of rawSockets) s.destroy();
		raw.close();
	});
});

after(() => {
	for (const close of closers) close();
});

interface Init {
	method?: string;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
	signal?: AbortSignal;
	onOpen?: () => void;
}

function target(port: number): PinnedTarget {
	return { addresses: [{ address: "127.0.0.1", family: 4 }], port, hostname: "site.example", tls: false };
}

/** The request as Workers sends it: pinned-http1 over a socket. */
function overSocket(port: number, path: string, init: Init = {}): Promise<Response> {
	return requestOverDuplex(new URL(`http://site.example:${port}${path}`), () => duplexTo(port), init);
}

/** The request as Node sends it: node:http on a pinned socket. */
function overNodeHttp(port: number, path: string, init: Init = {}): Promise<Response> {
	return requestPinned(new URL(`http://site.example:${port}${path}`), target(port), init, () =>
		connect({ host: "127.0.0.1", port }),
	);
}

interface Seen {
	status: number;
	statusText: string;
	url: string;
	ok: boolean;
	headers: Array<[string, string]>;
	hasBody: boolean;
	body: string;
}

async function seen(res: Response): Promise<Seen> {
	const drop = new Set(["date", "connection", "keep-alive"]);
	return {
		status: res.status,
		statusText: res.statusText,
		url: res.url,
		ok: res.ok,
		headers: [...res.headers].filter(([name]) => !drop.has(name)),
		hasBody: res.body !== null,
		body: await res.text(),
	};
}

/** Both paths give the same answer; that answer is returned. */
async function same(port: number, path: string, init: Init = {}): Promise<Seen> {
	const node = await seen(await overNodeHttp(port, path, init));
	const socket = await seen(await overSocket(port, path, init));
	assert.deepEqual(socket, node, `${path}: the answer over a socket is the one node:http gives`);
	return socket;
}

async function failure(work: Promise<unknown>): Promise<unknown> {
	try {
		await work;
	} catch (err) {
		return err;
	}
	assert.fail("expected a failure");
}

describe("pinned-http1: the same answers as the Node path", () => {
	test("a body with a length, its status text and repeated headers", async () => {
		const got = await same(httpPort, "/length?x=1#part");
		assert.equal(got.status, 200);
		assert.equal(got.statusText, "Fine");
		assert.equal(got.body, "hello");
		assert.equal(got.url, `http://site.example:${httpPort}/length?x=1`);
		assert.deepEqual(
			got.headers.find(([n]) => n === "x-twice"),
			["x-twice", "a, b"],
		);
	});

	test("a chunked body, small and large", async () => {
		assert.equal((await same(httpPort, "/chunked")).body, "one,two,three");
		assert.equal((await same(httpPort, "/big")).body, BIG);
	});

	test("a server that compresses anyway is decoded: gzip, deflate, br, two at once", async () => {
		assert.equal((await same(httpPort, "/gzip")).body, BIG);
		assert.equal((await same(httpPort, "/deflate")).body, "deflated text");
		assert.equal((await same(httpPort, "/br")).body, "brotli text");
		assert.equal((await same(httpPort, "/gzip-then-br")).body, "twice encoded");
		assert.equal((await same(httpPort, "/unknown-coding")).body, "left as sent");
	});

	test("a redirect is answered, not followed", async () => {
		const got = await same(httpPort, "/redirect");
		assert.equal(got.status, 302);
		assert.deepEqual(
			got.headers.find(([n]) => n === "location"),
			["location", "http://elsewhere.example/next"],
		);
	});

	test("answers without a body: 204, 304, HEAD", async () => {
		assert.equal((await same(httpPort, "/no-content")).hasBody, false);
		const notModified = await same(httpPort, "/not-modified");
		assert.equal(notModified.status, 304);
		assert.equal(notModified.hasBody, false);
		const head = await same(httpPort, "/length", { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.hasBody, false);
	});

	test("an error status is an answer", async () => {
		const got = await same(httpPort, "/error");
		assert.equal(got.status, 503);
		assert.equal(got.ok, false);
		assert.equal(got.body, "down");
	});

	test("the request: host, no encoding asked, the caller's headers, a body with its length", async () => {
		const res = await overSocket(httpPort, "/echo?q=a%20b", {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "Test/1", Host: "evil.example", "Accept-Encoding": "gzip" },
			body: '{"k":"vé"}',
		});
		const echo = (await res.json()) as { method: string; url: string; headers: Record<string, string>; body: string };
		assert.equal(echo.method, "POST");
		assert.equal(echo.url, "/echo?q=a%20b");
		assert.equal(echo.body, '{"k":"vé"}');
		assert.equal(echo.headers.host, `site.example:${httpPort}`, "the URL's host, whatever the caller says");
		assert.equal(echo.headers["accept-encoding"], "identity");
		assert.equal(echo.headers["content-type"], "application/json");
		assert.equal(echo.headers["user-agent"], "Test/1");
		assert.equal(echo.headers["content-length"], String(Buffer.byteLength('{"k":"vé"}')));
		assert.equal(echo.headers.accept, "*/*");
		assert.equal(echo.headers.connection, "close");

		// What the Node path sends, apart from the connection header.
		const node = (await (
			await overNodeHttp(httpPort, "/echo?q=a%20b", {
				method: "POST",
				headers: { "Content-Type": "application/json", "User-Agent": "Test/1" },
				body: '{"k":"vé"}',
			})
		).json()) as { headers: Record<string, string> };
		const { connection: _a, ...mine } = echo.headers;
		const { connection: _b, ...theirs } = node.headers;
		assert.deepEqual(mine, theirs);

		const get = (await (await overSocket(httpPort, "/echo")).json()) as { headers: Record<string, string> };
		assert.equal(get.headers["content-length"], undefined, "a GET without a body sends no length");
	});

	test("a header that would split the request is refused before anything is sent", async () => {
		const err = (await failure(overSocket(httpPort, "/echo", { headers: { "X-A": "1\r\nX-B: 2" } }))) as Error;
		assert.equal(err.message, "fetch failed");
	});
});

describe("pinned-http1: answers node:http would not write", () => {
	test("a body that runs until the server closes", async () => {
		assert.equal((await same(rawPort, "/until-close")).body, "read to the end");
	});

	test("an interim answer is read past", async () => {
		const got = await same(rawPort, "/interim");
		assert.equal(got.status, 200);
		assert.equal(got.body, "ok");
	});

	test("chunks cut anywhere across socket reads, with an extension and a trailer", async () => {
		assert.equal((await same(rawPort, "/split-chunks")).body, "abcdxyz");
	});

	test("a body cut short fails as fetch's does", async () => {
		for (const path of ["/cut-length", "/cut-chunked"]) {
			const res = await overSocket(rawPort, path);
			assert.equal(res.status, 200);
			const err = (await failure(res.text())) as Error;
			assert.ok(err instanceof TypeError, `${path}: a TypeError`);
			assert.equal(err.message, "terminated");
			const node = (await failure((await overNodeHttp(rawPort, path)).text())) as Error;
			assert.equal(node.message, "terminated", `${path}: as on Node`);
		}
	});

	test("what is not an HTTP answer, headers too large, and no answer at all fail the request", async () => {
		for (const path of ["/not-http", "/huge-head", "/silent"]) {
			const controller = new AbortController();
			const work = overSocket(rawPort, path, { signal: controller.signal });
			if (path === "/silent") {
				// The server says nothing: the request waits until its signal.
				setTimeout(() => controller.abort(new DOMException("too slow", "AbortError")), 30);
				const err = (await failure(work)) as Error;
				assert.equal(err.name, "AbortError");
				continue;
			}
			const err = (await failure(work)) as Error;
			assert.ok(err instanceof TypeError, `${path}: a TypeError`);
			assert.equal(err.message, "fetch failed");
			assert.ok(err.cause instanceof Error);
		}
	});
});

describe("a request says when it goes out", () => {
	test("on an open connection, whatever comes of it; not when nobody could be connected to", async () => {
		const gone = createNetServer();
		await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
		const { port: closedPort } = gone.address() as AddressInfo;
		await new Promise<void>((resolve) => gone.close(() => resolve()));
		for (const over of [overNodeHttp, overSocket]) {
			let out = 0;
			const onOpen = () => void out++;
			await (await over(httpPort, "/length", { onOpen })).text();
			await failure(over(rawPort, "/not-http", { onOpen }));
			assert.equal(out, 2);
			await failure(over(closedPort, "/length", { onOpen }));
			assert.equal(out, 2, over.name);
		}
	});

	test("https: not before the server has shown its certificate", async () => {
		let out = 0;
		const signal = AbortSignal.timeout(150);
		// This server takes the connection and says nothing.
		const err = await failure(requestPinned(new URL("https://site.example/"), { ...target(rawPort), tls: true }, { signal, onOpen: () => void out++ }));
		assert.deepEqual([(err as Error).name, out], ["TimeoutError", 0]);
	});
});

describe("pinned-http1: the signal", () => {
	test("aborted before the request: nothing is opened", async () => {
		let opened = 0;
		const err = await failure(
			requestOverDuplex(
				new URL("http://site.example/"),
				async () => {
					opened++;
					return duplexTo(httpPort);
				},
				{ signal: AbortSignal.abort(new Error("stop")) },
			),
		);
		assert.equal((err as Error).message, "stop");
		assert.equal(opened, 0);
	});

	test("aborted while the socket opens: the socket is closed when it arrives", async () => {
		const controller = new AbortController();
		let closed = 0;
		const work = requestOverDuplex(
			new URL("http://site.example/"),
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				const duplex = await duplexTo(httpPort);
				return {
					...duplex,
					close: () => {
						closed++;
						duplex.close();
					},
				};
			},
			{ signal: controller.signal },
		);
		setTimeout(() => controller.abort(new Error("gave up")), 5);
		assert.equal(((await failure(work)) as Error).message, "gave up");
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(closed, 1);
	});

	test("aborted while the body is read: the body fails with the signal's reason and the socket closes", async () => {
		const controller = new AbortController();
		let closed = 0;
		const res = await requestOverDuplex(
			new URL(`http://site.example:${rawPort}/slow-body`),
			async () => {
				const duplex = await duplexTo(rawPort);
				return {
					...duplex,
					close: () => {
						closed++;
						duplex.close();
					},
				};
			},
			{ signal: controller.signal },
		);
		assert.equal(res.status, 200);
		setTimeout(() => controller.abort(new Error("body took too long")), 10);
		assert.equal(((await failure(res.text())) as Error).message, "body took too long");
		assert.ok(closed >= 1);
	});

	test("a body that is cancelled closes the socket", async () => {
		let closed = 0;
		const res = await requestOverDuplex(new URL(`http://site.example:${httpPort}/big`), async () => {
			const duplex = await duplexTo(httpPort);
			return {
				...duplex,
				close: () => {
					closed++;
					duplex.close();
				},
			};
		});
		await res.body?.cancel();
		assert.ok(closed >= 1);
	});
});

// ── The socket: cloudflare:sockets, stood in for ───────────────────────────

interface Connected {
	hostname: string;
	port: number;
	secureTransport?: string;
	startTls?: { expectedServerHostname?: string } | "none";
}

function standInSockets(opts: { failFor?: string[]; refuseServerName?: boolean } = {}) {
	const connects: Connected[] = [];
	const socketFor = (record: Connected, fails: boolean) => {
		const opened = fails ? Promise.reject(new Error("proxy request failed")) : Promise.resolve({});
		opened.catch(() => {});
		return {
			readable: new ReadableStream<Uint8Array>(),
			writable: new WritableStream<Uint8Array>(),
			opened,
			closed: new Promise<void>(() => {}),
			close: async () => {},
			startTls(options?: { expectedServerHostname?: string }) {
				if (opts.refuseServerName && options?.expectedServerHostname) {
					throw new TypeError("The expectedServerHostname option is not currently supported in startTls.");
				}
				record.startTls = options ?? "none";
				return socketFor(record, false);
			},
		};
	};
	const connectWith = (
		address: { hostname: string; port: number },
		options?: { secureTransport?: "off" | "on" | "starttls" },
	) => {
		const record: Connected = { ...address, secureTransport: options?.secureTransport };
		connects.push(record);
		return socketFor(record, Boolean(opts.failFor?.includes(address.hostname)));
	};
	return { connects, connectWith };
}

describe("pinned-socket-workers: where the socket goes", () => {
	const addresses = [
		{ address: "2606:4700::6810:1", family: 6 as const },
		{ address: "93.184.216.34", family: 4 as const },
		{ address: "93.184.216.35", family: 4 as const },
	];

	test("http: to a checked address, never the host name", async () => {
		const { connects, connectWith } = standInSockets();
		await openPinnedOnWorkers({ addresses, port: 8080, hostname: "feeds.example", tls: false }, undefined, connectWith);
		assert.deepEqual(connects, [{ hostname: "93.184.216.34", port: 8080, secureTransport: "off" }]);
	});

	test("https to a host name: the address, then TLS under the host's name", async () => {
		const { connects, connectWith } = standInSockets();
		await openPinnedOnWorkers({ addresses, port: 443, hostname: "feeds.example", tls: true }, undefined, connectWith);
		assert.deepEqual(connects, [
			{
				hostname: "93.184.216.34",
				port: 443,
				secureTransport: "starttls",
				startTls: { expectedServerHostname: "feeds.example" },
			},
		]);
	});

	test("https to an address: TLS to that address, no other server name", async () => {
		const { connects, connectWith } = standInSockets();
		await openPinnedOnWorkers(
			{ addresses: [{ address: "93.184.216.34", family: 4 }], port: 443, hostname: "93.184.216.34", tls: true },
			undefined,
			connectWith,
		);
		assert.deepEqual(connects, [{ hostname: "93.184.216.34", port: 443, secureTransport: "on" }]);
	});

	test("an address that cannot be connected to: the next checked one, and nothing else", async () => {
		const { connects, connectWith } = standInSockets({ failFor: ["93.184.216.34", "93.184.216.35"] });
		await openPinnedOnWorkers({ addresses, port: 80, hostname: "feeds.example", tls: false }, undefined, connectWith);
		assert.deepEqual(
			connects.map((c) => c.hostname),
			["93.184.216.34", "93.184.216.35", "[2606:4700::6810:1]"],
		);

		// An IPv6 address is asked for in brackets.
		const none = standInSockets({ failFor: ["93.184.216.34", "93.184.216.35", "[2606:4700::6810:1]"] });
		const err = (await failure(
			openPinnedOnWorkers({ addresses, port: 80, hostname: "feeds.example", tls: false }, undefined, none.connectWith),
		)) as Error;
		assert.equal(err.message, "proxy request failed");
		assert.ok(none.connects.every((c) => c.hostname !== "feeds.example"));
	});

	test("a runtime that refuses the server name: the request is refused, not sent by host name", async () => {
		const { connects, connectWith } = standInSockets({ refuseServerName: true });
		const quiet = console.error;
		console.error = () => {};
		try {
			const err = await failure(
				openPinnedOnWorkers({ addresses, port: 443, hostname: "feeds.example", tls: true }, undefined, connectWith),
			);
			assert.ok(err instanceof PinnedTlsUnavailable);
			assert.ok((err as Error).cause instanceof TypeError);
		} finally {
			console.error = quiet;
		}
		// One attempt, to a checked address; no second try under another name or without TLS.
		assert.deepEqual(connects, [{ hostname: "93.184.216.34", port: 443, secureTransport: "starttls" }]);
		// http is not affected.
		await openPinnedOnWorkers({ addresses, port: 80, hostname: "feeds.example", tls: false }, undefined, connectWith);
	});

	test("what is not an address is never connected to", async () => {
		const { connects, connectWith } = standInSockets();
		const err = (await failure(
			openPinnedOnWorkers(
				{ addresses: [{ address: "feeds.example", family: 4 }], port: 80, hostname: "feeds.example", tls: false },
				undefined,
				connectWith,
			),
		)) as Error;
		assert.match(err.message, /not an IP address/);
		assert.equal(connects.length, 0);
	});

	test("an aborted signal stops before a socket is asked for", async () => {
		const { connects, connectWith } = standInSockets();
		const err = (await failure(
			openPinnedOnWorkers(
				{ addresses, port: 80, hostname: "feeds.example", tls: false },
				AbortSignal.abort(new Error("no time")),
				connectWith,
			),
		)) as Error;
		assert.equal(err.message, "no time");
		assert.equal(connects.length, 0);
	});
});
