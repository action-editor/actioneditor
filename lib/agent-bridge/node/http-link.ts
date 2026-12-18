/**
 * The bridge's line to the editor tab: a small server on 127.0.0.1 only.
 *
 *   GET  /events    the tab reads the bridge's calls here (an event stream)
 *   POST /message   the tab's hello, progress, questions and results
 *
 * Every request must come from an Action Editor page (`Origin`), name this
 * address itself (`Host`, so a name pointed at 127.0.0.1 gets nothing), and
 * carry the token of this run. Node only.
 */

import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AgentBridgeCore, TabLine } from "../bridge-core";
import {
	AGENT_BRIDGE_DEFAULT_PORT,
	AGENT_PAGE_ORIGINS,
	bearerToken,
	encodeEvent,
	type PairingCode,
	refuseBridgeRequest,
	type TabToBridge,
} from "../protocol";

/** A render can come back as a picture inside the JSON. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const PING_MS = 15_000;

export interface HttpLinkOptions {
	/** Listen here; when it is taken and `strictPort` is not set, any free port. */
	port?: number;
	strictPort?: boolean;
	origins?: readonly string[];
	token?: string;
	log?: (line: string) => void;
}

export interface HttpLink {
	code: PairingCode;
	close: () => Promise<void>;
}

export function newBridgeToken(): string {
	return randomBytes(24).toString("base64url");
}

function listen(server: http.Server, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const onError = (err: Error) => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.off("error", onError);
			const address = server.address();
			resolve(typeof address === "object" && address ? address.port : port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, "127.0.0.1");
	});
}

export async function startHttpLink(core: AgentBridgeCore, opts: HttpLinkOptions = {}): Promise<HttpLink> {
	const origins = opts.origins ?? AGENT_PAGE_ORIGINS;
	const token = opts.token ?? newBridgeToken();
	const log = opts.log ?? (() => {});
	let port = opts.port ?? AGENT_BRIDGE_DEFAULT_PORT;
	const lines = new Set<TabLine & { res: ServerResponse }>();
	let current: (TabLine & { res: ServerResponse }) | null = null;

	const cors = (req: IncomingMessage, res: ServerResponse): boolean => {
		const origin = req.headers.origin;
		if (!origin || !origins.includes(origin)) return false;
		res.setHeader("Access-Control-Allow-Origin", origin);
		res.setHeader("Vary", "Origin");
		res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, accept");
		res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
		res.setHeader("Access-Control-Max-Age", "600");
		// Chrome's preflight for a public page reaching this computer.
		res.setHeader("Access-Control-Allow-Private-Network", "true");
		return true;
	};

	const refuse = (res: ServerResponse, status: number, error: string) => {
		res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
		res.end(JSON.stringify({ error }));
	};

	const server = http.createServer((req, res) => {
		const path = (req.url ?? "/").split("?")[0];
		const allowedOrigin = cors(req, res);
		if (req.method === "OPTIONS") {
			res.writeHead(allowedOrigin && req.headers.host === `127.0.0.1:${port}` ? 204 : 403).end();
			return;
		}
		const refusal = refuseBridgeRequest(
			{ origin: req.headers.origin, host: req.headers.host, token: bearerToken(req.headers.authorization) },
			{ port, token, origins },
		);
		if (refusal) {
			log(`refused ${req.method} ${path}: ${refusal}`);
			refuse(res, 403, "refused");
			return;
		}

		if (req.method === "GET" && path === "/events") {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-store",
				"x-accel-buffering": "no",
			});
			res.write(": connected\n\n");
			const line: TabLine & { res: ServerResponse } = {
				res,
				send: (message) => {
					if (!res.writableEnded) res.write(encodeEvent(message));
				},
				close: () => {
					if (!res.writableEnded) res.end();
				},
			};
			lines.add(line);
			current = line;
			core.attachTab(line);
			log("the editor tab connected");
			const ping = setInterval(() => {
				if (!res.writableEnded) res.write(": ping\n\n");
			}, PING_MS);
			const gone = () => {
				clearInterval(ping);
				lines.delete(line);
				if (current === line) current = null;
				core.detachTab(line);
				log("the editor tab disconnected");
			};
			req.on("close", gone);
			return;
		}

		if (req.method === "POST" && path === "/message") {
			const line = current;
			if (!line) {
				refuse(res, 409, "no tab is connected");
				return;
			}
			const chunks: Buffer[] = [];
			let size = 0;
			let tooLarge = false;
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_BODY_BYTES) {
					tooLarge = true;
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => {
				if (tooLarge) {
					refuse(res, 413, "too large");
					return;
				}
				let message: TabToBridge | null = null;
				try {
					message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as TabToBridge;
				} catch {
					message = null;
				}
				if (!message || typeof message !== "object" || typeof message.type !== "string") {
					refuse(res, 400, "not a message");
					return;
				}
				core.tabMessage(line, message);
				res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
				res.end('{"ok":true}');
			});
			return;
		}

		refuse(res, 404, "not found");
	});

	try {
		port = await listen(server, port);
	} catch (err) {
		if (opts.strictPort || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
		port = await listen(server, 0);
	}
	log(`listening for the editor on 127.0.0.1:${port}`);

	return {
		code: { port, token },
		close: () =>
			new Promise((resolve) => {
				for (const line of lines) line.close();
				server.close(() => resolve());
				server.closeAllConnections?.();
			}),
	};
}
