/**
 * The Space as its own MCP server, so an AI assistant (Claude and others) talks
 * to the owner's Space directly: nothing goes through actioneditor.com.
 *
 *   POST /mcp/<key>            JSON-RPC (MCP Streamable HTTP, JSON answers, no session)
 *   POST /mcp                  the same, with "Authorization: Bearer <key>"
 *   GET  /mcp/<key>/file/<sha> a file a job made (the address job_status gives)
 *
 * Keys are made on the page (mcp-keys.ts). The tools are the page's forms
 * (recipes.ts), one each, plus job_status, list_jobs and cancel_job. A job runs
 * in the Space's editor tab as the page's do; a form's tool waits up to about
 * 50 seconds and otherwise returns the job's id for job_status. Files go in as
 * an https link (the Space downloads it) or as base64 for small ones.
 */

import dns from "node:dns/promises";
import type http from "node:http";
import net from "node:net";
import type { McpKeys } from "./mcp-keys";
import type { PanelRun } from "./panel";
import { type Field, RECIPES, type UploadedFile } from "./recipes";

type Req = http.IncomingMessage;
type Res = http.ServerResponse;

export interface McpHost {
	publicUrl: string;
	startRun(recipeId: string, values: Record<string, unknown>, files: Record<string, string | undefined>, from: "mcp"): { id: string } | { error: string };
	findRun(id: string): PanelRun | undefined;
	recentRuns(): PanelRun[];
	cancelRun(id: string): boolean;
	addFile(name: string, mime: string, bytes: Uint8Array): Promise<UploadedFile>;
	sendFile(res: Res, sha: string, name: string | null): Promise<boolean>;
	log(line: string): void;
}

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 30 * 1024 * 1024;
const MAX_URL_FILE = 512 * 1024 * 1024;
const MAX_B64_FILE = 20 * 1024 * 1024;
const WAIT_MS = 50_000;

/** Tool names an assistant sees for each form. */
const TOOL_OF: Record<string, string> = { narrate: "narrate", captions: "captions_from_audio", translate: "translate", export: "export_deck", gif: "make_gif", director: "ask_director" };

interface Rpc {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

export class SpaceMcp {
	constructor(
		private readonly host: McpHost,
		private readonly keys: McpKeys,
	) {}

	/** Answers /mcp routes; false for anything else. */
	async handle(req: Req, res: Res, url: URL): Promise<boolean> {
		const p = url.pathname;
		if (p !== "/mcp" && !p.startsWith("/mcp/")) return false;
		const file = /^\/mcp\/([^/]+)\/file\/([0-9a-f]{64})(?:\/([^/]*))?$/.exec(p);
		const inPath = /^\/mcp\/([^/]+)\/?$/.exec(p)?.[1];
		const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
		const key = file?.[1] ?? inPath ?? bearer;
		const check = this.keys.check(key);
		if (!check.ok) {
			reply(res, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: check.reason } });
			return true;
		}
		if (file) {
			if (req.method !== "GET") return reply(res, 405, { error: "GET only." });
			const known = this.host.recentRuns().some((r) => r.files.some((f) => f.sha === file[2]));
			if (!known) return reply(res, 404, { error: "No such file." });
			await this.host.sendFile(res, file[2], file[3] ? decodeURIComponent(file[3]) : null);
			return true;
		}
		if (req.method === "GET") {
			res.writeHead(405, { allow: "POST" });
			res.end();
			return true;
		}
		if (req.method === "DELETE") {
			res.writeHead(200);
			res.end();
			return true;
		}
		if (req.method !== "POST") return reply(res, 405, { error: "POST only." });
		let body: unknown;
		try {
			body = JSON.parse(await readBody(req));
		} catch (e) {
			return reply(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: e instanceof Error ? e.message : "Not JSON." } });
		}
		const base = `${this.host.publicUrl}/mcp/${encodeURIComponent(String(key))}`;
		const one = (m: Rpc) => this.answer(m, base);
		if (Array.isArray(body)) {
			const out = (await Promise.all(body.map((m) => one(m as Rpc)))).filter(Boolean);
			if (!out.length) return accepted(res);
			return reply(res, 200, out);
		}
		const out = await one(body as Rpc);
		return out ? reply(res, 200, out) : accepted(res);
	}

	private async answer(m: Rpc, base: string): Promise<Record<string, unknown> | null> {
		const id = m.id;
		if (id === undefined || id === null) return null; // a notification
		const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
		const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
		try {
			switch (m.method) {
				case "initialize": {
					const asked = String(m.params?.protocolVersion ?? "");
					return ok({
						protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: "action-editor-space", title: "Action Editor worker (your Hugging Face Space)", version: "1.0.0" },
						instructions:
							"This is the user's own Action Editor worker, a Hugging Face Space. Each tool other than job_status, list_jobs and cancel_job runs one job in the Space's video editor. " +
							"A tool waits up to about 50 seconds; if the job is still running it returns its job_id: call job_status with it (it waits too) until state is done, failed or cancelled. " +
							"Finished jobs list their files with a download url. Give files as an https link (file_url) or, for small ones, base64 (file_base64 with file_name). Jobs run one at a time.",
					});
				}
				case "ping":
					return ok({});
				case "tools/list":
					return ok({ tools: this.tools() });
				case "tools/call": {
					const name = String(m.params?.name ?? "");
					const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
					try {
						const result = await this.call(name, args, base);
						return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result });
					} catch (e) {
						return ok({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
					}
				}
				default:
					return fail(-32601, `No method ${m.method}.`);
			}
		} catch (e) {
			return fail(-32603, e instanceof Error ? e.message : String(e));
		}
	}

	tools(): Record<string, unknown>[] {
		const forms = RECIPES.map((r) => {
			const properties: Record<string, unknown> = {};
			const required: string[] = [];
			for (const f of r.fields) {
				if (f.kind === "file") {
					properties[`${f.name}_url`] = { type: "string", description: `${f.label}: an https link the Space downloads (up to 512 MB), or a file url from job_status (used directly).` };
					properties[`${f.name}_base64`] = { type: "string", description: `${f.label}: the file itself, base64 (up to 20 MB). Give ${f.name}_name too.` };
					properties[`${f.name}_name`] = { type: "string", description: "The file's name with its extension, such as talk.mp4." };
					continue;
				}
				properties[f.name] = schemaOf(f);
				if (f.required) required.push(f.name);
			}
			return {
				name: TOOL_OF[r.id] ?? r.id,
				title: r.title,
				description: `${r.title}: ${r.blurb} Runs on the user's own Space; returns the job's files (download links) when done, or a job_id for job_status.`,
				inputSchema: { type: "object", properties, required, additionalProperties: false },
			};
		});
		return [
			...forms,
			{
				name: "job_status",
				title: "A job's state and files",
				description: "A job's state, progress and files. Waits up to wait_seconds (default 50) for it to finish.",
				inputSchema: { type: "object", properties: { job_id: { type: "string" }, wait_seconds: { type: "number", minimum: 0, maximum: 55 } }, required: ["job_id"], additionalProperties: false },
				annotations: { readOnlyHint: true },
			},
			{
				name: "list_jobs",
				title: "Recent jobs",
				description: "The Space's recent jobs (newest first), from its page and from assistants.",
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
				annotations: { readOnlyHint: true },
			},
			{
				name: "cancel_job",
				title: "Cancel a job",
				description: "Stops a waiting or running job.",
				inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"], additionalProperties: false },
				annotations: { destructiveHint: false },
			},
		];
	}

	private async call(name: string, args: Record<string, unknown>, base: string): Promise<Record<string, unknown>> {
		if (name === "job_status") return this.wait(String(args.job_id ?? ""), base, Math.min(55, Math.max(0, Number(args.wait_seconds ?? 50))) * 1000);
		if (name === "list_jobs") return { jobs: this.host.recentRuns().slice(0, 20).map((r) => view(r, base)) };
		if (name === "cancel_job") return { cancelled: this.host.cancelRun(String(args.job_id ?? "")) };
		const recipe = RECIPES.find((r) => (TOOL_OF[r.id] ?? r.id) === name);
		if (!recipe) throw new Error(`No tool ${name}.`);
		const files: Record<string, string | undefined> = {};
		for (const f of recipe.fields) {
			if (f.kind !== "file") continue;
			const link = args[`${f.name}_url`];
			const b64 = args[`${f.name}_base64`];
			const fname = String(args[`${f.name}_name`] ?? "");
			if (typeof link === "string" && link) files[f.name] = this.ownFile(link) ?? (await this.fetchFile(link, fname)).sha;
			else if (typeof b64 === "string" && b64) {
				const bytes = Buffer.from(b64, "base64");
				if (bytes.length > MAX_B64_FILE) throw new Error(`${f.label}: over 20 MB; give a link (${f.name}_url) instead.`);
				if (!fname) throw new Error(`Give ${f.name}_name with ${f.name}_base64.`);
				files[f.name] = (await this.host.addFile(fname, "", new Uint8Array(bytes))).sha;
			}
		}
		const values: Record<string, unknown> = {};
		for (const f of recipe.fields) if (f.kind !== "file" && args[f.name] !== undefined) values[f.name] = args[f.name];
		const started = this.host.startRun(recipe.id, values, files, "mcp");
		if ("error" in started) throw new Error(started.error);
		this.host.log(`mcp: ${name} → job ${started.id}`);
		return this.wait(started.id, base, WAIT_MS);
	}

	private async wait(id: string, base: string, ms: number): Promise<Record<string, unknown>> {
		const until = Date.now() + ms;
		for (;;) {
			const run = this.host.findRun(id);
			if (!run) throw new Error("No such job (the Space keeps its 40 newest).");
			if (run.state === "done" || run.state === "failed" || run.state === "cancelled" || Date.now() >= until) return view(run, base);
			await new Promise((r) => setTimeout(r, 1000));
		}
	}

	/** A link to a file of one of this Space's own jobs (job_status gives them): used as it is, not downloaded again. */
	private ownFile(link: string): string | null {
		let u: URL;
		try {
			u = new URL(link);
		} catch {
			return null;
		}
		if (u.origin !== new URL(this.host.publicUrl).origin) return null;
		const sha = /^\/mcp\/[^/]+\/file\/([0-9a-f]{64})(?:\/|$)/.exec(u.pathname)?.[1];
		return sha && this.host.recentRuns().some((r) => r.files.some((f) => f.sha === sha)) ? sha : null;
	}

	/** Downloads an https link into the Space, refusing addresses inside it. */
	private async fetchFile(link: string, name: string): Promise<UploadedFile> {
		let url: URL;
		try {
			url = new URL(link);
		} catch {
			throw new Error("file_url is not a link.");
		}
		for (let hop = 0; ; hop++) {
			if (url.protocol !== "https:") throw new Error("Only https links are fetched.");
			await assertPublicHost(url.hostname);
			const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10 * 60_000) });
			if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
				if (hop >= 4) throw new Error("Too many redirects.");
				url = new URL(String(r.headers.get("location")), url);
				continue;
			}
			if (!r.ok) throw new Error(`The link answered ${r.status}.`);
			const len = Number(r.headers.get("content-length") ?? 0);
			if (len > MAX_URL_FILE) throw new Error("That file is over 512 MB.");
			const parts: Uint8Array[] = [];
			let size = 0;
			const reader = (r.body as ReadableStream<Uint8Array>).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.length;
				if (size > MAX_URL_FILE) {
					await reader.cancel();
					throw new Error("That file is over 512 MB.");
				}
				parts.push(value);
			}
			const fromPath = decodeURIComponent(url.pathname.split("/").pop() ?? "");
			return this.host.addFile(name || fromPath || "file", (r.headers.get("content-type") ?? "").split(";")[0], new Uint8Array(Buffer.concat(parts)));
		}
	}
}

function schemaOf(f: Field): Record<string, unknown> {
	const d = f.hint ? `${f.label}. ${f.hint}` : f.label;
	if (f.kind === "number") return { type: "number", description: d, ...(f.min !== undefined ? { minimum: f.min } : {}), ...(f.max !== undefined ? { maximum: f.max } : {}), ...(f.value !== undefined ? { default: f.value } : {}) };
	if (f.kind === "checkbox") return { type: "boolean", description: d, ...(f.value !== undefined ? { default: f.value } : {}) };
	if (f.kind === "select" && f.options) {
		return { type: "string", enum: f.options.map((o) => o.value), description: `${d}: ${f.options.map((o) => `${o.value || '""'} = ${o.label}`).join("; ")}`, ...(f.value !== undefined ? { default: f.value } : {}) };
	}
	return { type: "string", description: d };
}

function view(r: PanelRun, base: string): Record<string, unknown> {
	return {
		job_id: r.id,
		title: r.title,
		state: r.state,
		progress: Math.round(r.progress * 100) / 100,
		step: r.label,
		...(r.error ? { error: r.error } : {}),
		...(r.text ? { text: r.text } : {}),
		files: r.files.map((f) => ({
			name: f.name,
			size: f.size,
			mime: f.mime,
			url: `${base}/file/${f.sha}/${encodeURIComponent(f.name)}`,
			...(f.bucketKey ? { in_bucket: `${f.bucketId ? `${f.bucketId}/` : ""}${f.bucketKey}` } : {}),
		})),
		...(r.state === "queued" || r.state === "running" ? { next: "Call job_status with this job_id." } : {}),
	};
}

/** Refuses loopback, private, link-local and similar addresses (the Space's own ports among them). */
export async function assertPublicHost(hostname: string): Promise<void> {
	const host = hostname.replace(/^\[|\]$/g, "");
	const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
	if (!addrs.length) throw new Error("That link's host is not found.");
	for (const a of addrs) if (privateAddress(a)) throw new Error("That link points inside a private network.");
}

export function privateAddress(a: string): boolean {
	const v4 = a.startsWith("::ffff:") ? a.slice(7) : a;
	if (net.isIPv4(v4)) {
		const [x, y] = v4.split(".").map(Number);
		return x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || x >= 224;
	}
	const s = a.toLowerCase();
	return s === "::" || s === "::1" || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb") || s.startsWith("ff");
}

function reply(res: Res, status: number, data: unknown): true {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(data));
	return true;
}

function accepted(res: Res): true {
	res.writeHead(202);
	res.end();
	return true;
}

function readBody(req: Req): Promise<string> {
	return new Promise((resolve, reject) => {
		const parts: Buffer[] = [];
		let size = 0;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY) {
				req.destroy();
				reject(new Error("Too big: give files over 20 MB as a link."));
				return;
			}
			parts.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
		req.on("error", reject);
	});
}
