/**
 * The internet played locally, for tests of requests sent through
 * requestPublicUrl (lib/rss/public-url.ts): readUrlBytes, fetchPublicFeed,
 * verifyMediaLink and the webhook forward. Names resolve to what the test
 * says, and every socket the code opens goes to one local HTTP server. All of
 * it is recorded: the names looked up, the addresses each socket was asked for
 * (so a test can show a private address was never connected to), and each
 * request the server received.
 *
 * A socket asked for with tls is a plain one here: the request is still
 * written as https would write it, minus the encryption. What the real socket
 * does with the server name is tested on connectPinned itself.
 *
 * The public addresses the tests give names (93.184.216.x, 151.101.1.x,
 * 2606:4700::x) are real public ones, never contacted: every socket goes to
 * the local server. The documentation ranges (203.0.113.0/24 and the like)
 * cannot stand in, since isPrivateIp refuses them.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, isIP, type Socket } from "node:net";
import type { PinnedTarget } from "../../lib/rss/pinned-request";
import type { PublicRequestDeps } from "../../lib/rss/public-url";

/** A request as the stand-in server received it. */
export interface Asked {
	method: string;
	/** Path and query. */
	path: string;
	headers: IncomingMessage["headers"];
	body: string;
}

export interface StandInNet {
	/** The resolver and socket stand-ins, for the code under test. */
	net: PublicRequestDeps;
	/** Every name looked up, in order. */
	lookups: string[];
	/** Every socket asked for, in order. */
	connects: PinnedTarget[];
	/** Every request the server received, in order. */
	asked: Asked[];
}

/** What a name resolves to: its addresses, or a function of which lookup of it this is (1 for the first). */
export type NameAnswer = string[] | ((nth: number) => string[]);

/**
 * Runs `fn` on a stand-in network whose server answers each request with
 * `answer`, once the request's body is in. A name missing from `names` does
 * not resolve. The server and its sockets are closed after.
 */
export async function withStandInNet<T>(
	answer: (req: IncomingMessage, res: ServerResponse) => void,
	names: Record<string, NameAnswer>,
	fn: (net: StandInNet) => Promise<T>,
): Promise<T> {
	const asked: Asked[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			asked.push({
				method: req.method ?? "",
				path: req.url ?? "",
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			});
			answer(req, res);
		});
	});
	const open = new Set<Socket>();
	server.on("connection", (socket) => {
		open.add(socket);
		socket.on("close", () => open.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;

	const lookups: string[] = [];
	const connects: PinnedTarget[] = [];
	const times = new Map<string, number>();
	const net: PublicRequestDeps = {
		lookup: async (hostname) => {
			lookups.push(hostname);
			const nth = (times.get(hostname) ?? 0) + 1;
			times.set(hostname, nth);
			const rule = names[hostname];
			const addresses = typeof rule === "function" ? rule(nth) : rule;
			if (!addresses) {
				throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
			}
			return addresses.map((address) => ({ address, family: isIP(address) }));
		},
		connect: (target) => {
			connects.push(target);
			return connect(port, "127.0.0.1");
		},
	};
	try {
		return await fn({ net, lookups, connects, asked });
	} finally {
		for (const socket of open) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

/** Waits until `check()` holds, for at most `ms`. */
export async function waitFor(check: () => boolean, ms = 2_000): Promise<void> {
	const until = Date.now() + ms;
	while (!check()) {
		if (Date.now() > until) throw new Error(`still not so after ${ms} ms`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
