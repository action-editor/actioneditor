/** Serves a node's fetch-style handler from Node's http module. Node only. */

import http from "node:http";
import { Readable } from "node:stream";

export interface ServedNode {
	url: string;
	port: number;
	close(): Promise<void>;
}

export type FetchHandler = (req: Request) => Promise<Response>;

/** Answers one request from Node's http module with a fetch-style handler. */
export async function serveRequest(handler: FetchHandler, req: http.IncomingMessage, res: http.ServerResponse, base: string): Promise<void> {
	const ctl = new AbortController();
	res.on("close", () => ctl.abort());
	try {
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
		const hasBody = req.method !== "GET" && req.method !== "HEAD";
		const request = new Request(new URL(req.url ?? "/", base), {
			method: req.method,
			headers,
			body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
			signal: ctl.signal,
			// @ts-expect-error Node's fetch needs this for a streamed body; not in the DOM types.
			duplex: "half",
		});
		const response = await handler(request);
		const out: Record<string, string> = {};
		response.headers.forEach((v, k) => {
			out[k] = v;
		});
		const bytes = response.body ? Buffer.from(await response.arrayBuffer()) : null;
		if (bytes) out["content-length"] = String(bytes.length);
		res.writeHead(response.status, out);
		res.end(bytes ?? undefined);
	} catch (err) {
		if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
	}
}

export function serveNode(handler: FetchHandler, opts: { port?: number; host?: string } = {}): Promise<ServedNode> {
	const host = opts.host ?? "127.0.0.1";
	const sockets = new Set<import("node:net").Socket>();
	const server = http.createServer((req, res) => void serveRequest(handler, req, res, `http://${host}`));
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port ?? 0, host, () => {
			const port = (server.address() as { port: number }).port;
			resolve({
				url: `http://${host}:${port}`,
				port,
				close: () =>
					new Promise<void>((r) => {
						for (const s of sockets) s.destroy();
						server.close(() => r());
					}),
			});
		});
	});
}
