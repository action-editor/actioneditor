/**
 * The bridge as an MCP server over plain HTTP, for the desktop app.
 *
 *   POST /<secret>/mcp    one MCP request, answered with JSON
 *   GET  /<secret>/mcp    an event stream that ends at once (there is none)
 *
 * The app's own window is the editor, so there is no pairing link: the secret
 * in the address is the key. Every request gets one JSON answer and no event
 * stream, because the same address is also reached through a Cloudflare quick
 * tunnel, which carries no Server-Sent Events. A call that outlasts
 * `answerWithinMs` answers with a job id instead, and editor_job reads the
 * rest, so no request is held open longer than a tunnel keeps one.
 *
 * It listens on 127.0.0.1 only. A request that came through the tunnel names
 * another host; the first of those in a tunnel's life waits for the person's
 * yes in the app (`approveRemote`). Node only.
 */

import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { BridgeToolDef, CallContext, ToolResult } from "../bridge-core";
import { type BridgeMcpServerOptions, createBridgeMcpServer, type McpToolHost } from "./mcp-server";

export const JOB_TOOL = "editor_job";
/**
 * Shorter than the 100 seconds Cloudflare gives an origin to answer, and than
 * the 60 seconds many MCP clients wait before they give a call up as timed out
 * (seen with opencode 1.19.6, 2026-11-21: at 60 the two raced and the client
 * never read the "running" answer).
 */
export const ANSWER_WITHIN_MS = 40_000;
const JOB_KEEP_MS = 30 * 60_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function newMcpSecret(): string {
	return randomBytes(24).toString("base64url");
}

interface Job {
	tool: string;
	result: Promise<ToolResult>;
	done: ToolResult | null;
	stop: AbortController;
	startedAt: number;
	lastMessage: string | null;
	/** Answered "running": the client has a job id and the work goes on without a request open. */
	handedOver: boolean;
}

function textResult(body: Record<string, unknown>, isError = false): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, ...(isError ? { isError: true } : {}) };
}

/**
 * The tool host with one more tool, editor_job: a call still running after
 * `answerWithinMs` is answered with `{ status: "running", jobId }` and keeps
 * running; editor_job waits for it again, or stops it.
 */
export function withJobs(host: McpToolHost, opts: { answerWithinMs?: number; now?: () => number; log?: (line: string) => void; reloadHint?: string } = {}): McpToolHost {
	const within = opts.answerWithinMs ?? ANSWER_WITHIN_MS;
	const now = opts.now ?? Date.now;
	const log = opts.log ?? (() => {});
	const reload = opts.reloadHint ?? "reload the page the editor is open in";
	/** Tools that only read, or that manage the connection: they are let through while another call is still running. */
	const passes = (name: string) => name === "editor_connect";
	/** A call already answered "running" and still not done: the editor runs one call at a time, so anything new waits behind it. */
	const holdingUp = (): [string, Job] | null => {
		for (const entry of jobs) if (!entry[1].done && entry[1].handedOver) return entry;
		return null;
	};
	const jobs = new Map<string, Job>();
	let next = 1;

	const sweep = () => {
		for (const [id, job] of jobs) if (job.done && now() - job.startedAt > JOB_KEEP_MS) jobs.delete(id);
	};
	const running = (id: string, job: Job): ToolResult =>
		textResult({
			status: "running",
			jobId: id,
			tool: job.tool,
			seconds: Math.round((now() - job.startedAt) / 1000),
			...(job.lastMessage ? { progress: job.lastMessage } : {}),
			note: `Still running in the editor. Call ${JOB_TOOL} { jobId: "${id}" } to wait for it; { jobId, stop: true } stops it. If it never finishes and a stop does not help, ask the person to reload the editor: ${reload}.`,
		});
	const wait = async (id: string, job: Job): Promise<ToolResult> => {
		if (job.done) {
			jobs.delete(id);
			return job.done;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), within);
		});
		const result = await Promise.race([job.result, late]);
		clearTimeout(timer);
		if (result === null) {
			if (!job.handedOver) log(`${job.tool} is still running after ${Math.round((now() - job.startedAt) / 1000)} s: answered as ${id}`);
			job.handedOver = true;
			return running(id, job);
		}
		jobs.delete(id);
		return result;
	};

	const jobTool: BridgeToolDef = {
		name: JOB_TOOL,
		description: `Wait for an editor tool that answered { status: "running", jobId }, or stop it. Answers with the tool's own result once it is done, or with running again after about ${Math.round(within / 1000)} seconds.`,
		inputSchema: {
			type: "object",
			properties: {
				jobId: { type: "string", description: "From the running answer." },
				stop: { type: "boolean", description: "True to stop the work." },
			},
			required: ["jobId"],
		},
	};

	return {
		listTools: () => [...host.listTools(), jobTool],
		onToolsChanged: (fn) => host.onToolsChanged(fn),
		callTool: async (name, args, ctx: CallContext = {}) => {
			sweep();
			if (name === JOB_TOOL) {
				const id = typeof args?.jobId === "string" ? args.jobId : "";
				const job = jobs.get(id);
				if (!job) return textResult({ error: `No job ${id || "(none named)"}. It may have finished and been read already.` }, true);
				if (args?.stop === true) {
					job.stop.abort();
					jobs.delete(id);
					log(`${job.tool} (${id}) stopped by the AI app after ${Math.round((now() - job.startedAt) / 1000)} s`);
					return textResult({ status: "stopped", jobId: id, tool: job.tool });
				}
				return wait(id, job);
			}
			// One call at a time in the editor: a new call behind one that is still running would only
			// wait and look like a timeout. Say what is running and how to wait for it or stop it.
			const blocker = passes(name) ? null : holdingUp();
			if (blocker) {
				const [blockerId, blocking] = blocker;
				return textResult(
					{
						status: "busy",
						tool: name,
						runningTool: blocking.tool,
						jobId: blockerId,
						seconds: Math.round((now() - blocking.startedAt) / 1000),
						...(blocking.lastMessage ? { progress: blocking.lastMessage } : {}),
						note: `${name} was not started: the editor is still running ${blocking.tool}. Call ${JOB_TOOL} { jobId: "${blockerId}" } to wait for it, or { jobId: "${blockerId}", stop: true } to stop it, then call ${name} again. If it stays stuck after a stop, ask the person to reload the editor: ${reload}.`,
					},
					true,
				);
			}
			const id = `job_${next++}`;
			const stop = new AbortController();
			const job: Job = { tool: name, result: Promise.resolve({ content: [] }), done: null, stop, startedAt: now(), lastMessage: null, handedOver: false };
			// The client giving up on this request before it is answered stops the work; after the running answer it does not.
			let answered = false;
			ctx.signal?.addEventListener("abort", () => {
				if (!answered) stop.abort();
			});
			job.result = host
				.callTool(name, args, {
					signal: stop.signal,
					onProgress: (p) => {
						if (p.message) job.lastMessage = p.message;
						if (!answered) ctx.onProgress?.(p);
					},
				})
				.then((r) => {
					job.done = r;
					const seconds = Math.round((now() - job.startedAt) / 1000);
					if (r.isError || seconds >= 5) log(`${name} ${r.isError ? "failed" : "done"} in ${seconds} s`);
					return r;
				});
			jobs.set(id, job);
			const result = await wait(id, job);
			answered = true;
			return result;
		},
	};
}

export interface HttpMcpOptions {
	port: number;
	/** When the port is taken, any free one. */
	strictPort?: boolean;
	secret: string;
	version: string;
	server?: BridgeMcpServerOptions;
	answerWithinMs?: number;
	/** How the person reloads the editor, in words an AI passes on when a call is stuck. */
	reloadHint?: string;
	/**
	 * A request that did not name this computer came through the tunnel. Asked
	 * once per `resetRemoteApproval()`; false refuses it.
	 */
	approveRemote?: () => Promise<boolean>;
	log?: (line: string) => void;
}

export interface HttpMcp {
	port: number;
	/** The address a client on this computer uses. */
	localUrl: string;
	/** The path every address ends with, secret included. */
	path: string;
	/** A new tunnel: the next request through it asks the person again. */
	resetRemoteApproval: () => void;
	close: () => Promise<void>;
}

function listen(server: http.Server, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const onError = (err: Error) => reject(err);
		server.once("error", onError);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", onError);
			const address = server.address();
			resolve(typeof address === "object" && address ? address.port : port);
		});
	});
}

function readJson(req: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error("too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				reject(new Error("not JSON"));
			}
		});
		req.on("error", reject);
	});
}

/** A request that named this computer itself, not a tunnel's public name. */
export function isLoopbackHost(host: string | undefined, port: number): boolean {
	return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export async function startHttpMcp(core: McpToolHost, opts: HttpMcpOptions): Promise<HttpMcp> {
	const log = opts.log ?? (() => {});
	const host = withJobs(core, {
		log,
		...(opts.reloadHint ? { reloadHint: opts.reloadHint } : {}),
		...(opts.answerWithinMs === undefined ? {} : { answerWithinMs: opts.answerWithinMs }),
	});
	const pathName = `/${opts.secret}/mcp`;
	let port = opts.port;
	let remote: Promise<boolean> | null = null;

	const plain = (res: ServerResponse, status: number, message: string) => {
		res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
		res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
	};

	const server = http.createServer((req, res) => {
		let asked = "";
		// One line a request, for "the AI app says it cannot reach the editor". The key is never written.
		res.on("finish", () => {
			const where = (req.url ?? "/").split("?")[0].replace(pathName, "/<key>/mcp").slice(0, 80);
			const from = isLoopbackHost(req.headers.host, port) ? "this computer" : "shared address";
			log(`${req.method} ${where} from ${from} -> ${res.statusCode} ${asked}(${String(req.headers["user-agent"] ?? "").slice(0, 40)})`);
		});
		void (async () => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			// A wrong or missing secret is told nothing, not even that something is here.
			if (url.pathname !== pathName) {
				res.writeHead(404).end();
				return;
			}
			// The spec lets a server with no event stream answer GET with 405, but claude.ai and ChatGPT take
			// that for a failed connection (as app/api/mcp/route.ts found). An event stream that ends at once
			// says the same thing in a way they accept, and holds nothing open through a tunnel.
			if (req.method === "GET") {
				// "retry" asks the client to wait ten minutes before it opens another; without it some ask again every second.
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" }).end("retry: 600000\n\n");
				return;
			}
			// Nothing is kept between requests, so there is no session to end.
			if (req.method === "DELETE") {
				res.writeHead(200).end();
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405, { allow: "GET, POST, DELETE" }).end();
				return;
			}
			if (!isLoopbackHost(req.headers.host, port)) {
				if (!opts.approveRemote) {
					plain(res, 403, "This address is for this computer only.");
					return;
				}
				remote ??= opts.approveRemote().catch(() => false);
				if (!(await remote)) {
					plain(res, 403, "The person at the computer did not allow this connection.");
					return;
				}
			}
			let body: unknown;
			try {
				body = await readJson(req);
			} catch {
				plain(res, 400, "The request body is not JSON, or is too large.");
				return;
			}
			// What was asked, for the log: the method names and the protocol a client opened with. No arguments.
			{
				const list = (Array.isArray(body) ? body : [body]) as Array<{ method?: unknown; params?: { protocolVersion?: unknown; clientInfo?: { name?: unknown } } }>;
				const first = list[0]?.params;
				asked = `${list.map((m) => String(m?.method ?? "answer")).join(",").slice(0, 80)} ${first?.protocolVersion ? `protocol ${String(first.protocolVersion).slice(0, 12)} client ${String(first.clientInfo?.name ?? "").slice(0, 30)} ` : ""}accept "${String(req.headers.accept ?? "").slice(0, 50)}" `;
			}
			// Some clients will not go on without a session id from the opening answer. It names nothing here.
			if (!Array.isArray(body) && (body as { method?: unknown } | null)?.method === "initialize") {
				res.setHeader("mcp-session-id", randomBytes(16).toString("hex"));
			}
			// One request, one answer: nothing is kept between requests, so a tunnel that moves is no trouble.
			const mcp = createBridgeMcpServer(host, opts.version, { ...opts.server, listChanged: false });
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
			res.on("close", () => {
				void transport.close().catch(() => undefined);
				void mcp.close().catch(() => undefined);
			});
			await mcp.connect(transport);
			await transport.handleRequest(req, res, body);
		})().catch((err) => {
			log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
			if (!res.headersSent) plain(res, 500, "The request could not be answered.");
			else res.end();
		});
	});

	try {
		port = await listen(server, opts.port);
	} catch (err) {
		if (opts.strictPort || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
		port = await listen(server, 0);
	}
	log(`AI apps reach the editor at 127.0.0.1:${port}`);

	return {
		port,
		localUrl: `http://127.0.0.1:${port}${pathName}`,
		path: pathName,
		resetRemoteApproval: () => {
			remote = null;
		},
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}
