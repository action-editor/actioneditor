/**
 * One short conversation with a person's tool server: connect, do one thing, hang up.
 *
 * The protocol is the MCP SDK's client over Streamable HTTP, given a fetch that goes through our
 * guard (lib/tool-servers/net.ts). The SDK is not given an auth provider: the sign-in headers
 * are added by the guard, to the saved origin only, and a 401 is reported to the caller, which
 * decides whether to refresh a token (lib/tool-servers/service.ts).
 *
 * Kept out on purpose, so a server we do not know can ask nothing of us:
 * - no client capabilities are declared (no sampling, no elicitation, no roots), so the SDK
 *   answers any such request from the server with "method not found";
 * - no listening stream, no reconnection, no resumption;
 * - `tools/list` and `tools/call` only. No resources, prompts or tasks;
 * - a tool's output schema is never compiled or checked here (the SDK's `listTools` would
 *   compile a stranger's JSON Schema; this file sends the plain request).
 *
 * What a server answers is cut down to a size an agent can read and returned as plain data.
 * The caller marks it as third-party content.
 *
 * Server only, or the desktop app's main process (lib/desktop/node/tool-server-client.ts gives
 * it the app's own checked request).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { guardedFetch, type PublicRequest, TOOL_SERVER_MAX_METADATA_BYTES, TOOL_SERVER_MAX_RESPONSE_BYTES, ToolServerError } from "./net";

/** How long listing a server's tools may take, connection included. */
export const TOOL_SERVER_LIST_TIMEOUT_MS = 30_000;
/**
 * How long one tool call may take, connection included. The MCP route runs for at most 300
 * seconds (`maxDuration` in app/api/mcp/route.ts); this leaves room for saving a file after it.
 */
export const TOOL_SERVER_CALL_TIMEOUT_MS = 120_000;

export const MAX_TOOLS_LISTED = 200;
const MAX_LIST_PAGES = 5;
const MAX_TOOL_NAME_CHARS = 128;
const MAX_DESCRIPTION_CHARS = 600;
/** A tool's input schema is passed on whole up to this many characters of JSON. */
export const MAX_SCHEMA_CHARS = 6_000;
/** With one tool asked for by name. */
export const MAX_ONE_SCHEMA_CHARS = 24_000;
/** The most text of one tool result handed back to the calling agent. */
export const MAX_RESULT_TEXT_CHARS = 40_000;
export const MAX_STRUCTURED_CHARS = 20_000;
const MAX_CONTENT_ITEMS = 40;
const MAX_LINKS = 20;
/** Embedded pictures and sounds kept from one result, for saving. */
export const MAX_EMBEDDED_FILES = 4;

export interface ToolServerTarget {
	url: string;
	/** Sign-in headers, sent to the address's own origin only. */
	headers: Record<string, string>;
}

export interface ToolServerNetDeps {
	/** One checked request. Tests answer as a fake server here; the desktop app sends its own. */
	request?: PublicRequest;
	/** Plain-http addresses that may be asked (lib/tool-servers/net.ts). The desktop app only. */
	plainHttp?: (url: URL) => boolean;
	timeoutMs?: number;
	maxBytes?: number;
}

export interface RemoteServerInfo {
	name: string | null;
	version: string | null;
}

export interface RemoteTool {
	name: string;
	description: string;
	/** The tool's input schema, or a short stand-in when it is too large to pass on. */
	inputSchema: unknown;
	schemaTruncated?: boolean;
	readOnly?: boolean;
	destructive?: boolean;
}

export interface EmbeddedFile {
	kind: "image" | "audio";
	mime: string;
	bytes: Uint8Array;
}

export interface RemoteLink {
	uri: string;
	name?: string;
	mime?: string;
}

/** A tool's answer, cut to size. Everything in it is the server's word. */
export interface RemoteToolResult {
	isError: boolean;
	text: string;
	structured?: unknown;
	links: RemoteLink[];
	/** Pictures and sounds the result carried, kept as bytes for saving. Never returned to an agent as base64. */
	embedded: EmbeddedFile[];
	/** Something was left out: text over the limit, an oversized structure, content of a kind not passed on. */
	truncated: boolean;
	omitted: string[];
}

const clip = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(/\0/g, "").slice(0, max) : "");

/** What a failed SDK call was, as one of our own errors. */
function asToolServerError(err: unknown, seen: { unauthorized: boolean; lastStatus: number | null }, timedOut: boolean): ToolServerError {
	if (err instanceof ToolServerError) return err;
	if (seen.unauthorized) return new ToolServerError("unauthorized", "The tool server refused the sign-in.");
	if (timedOut) return new ToolServerError("timeout", "The tool server took too long to answer.");
	if (err instanceof StreamableHTTPError) {
		if (err.code === 401) return new ToolServerError("unauthorized", "The tool server refused the sign-in.");
		if (err.code === 403) return new ToolServerError("forbidden", "The tool server does not allow this account to do that.");
		if (err.code === 404 || err.code === 405) return new ToolServerError("protocol", "No MCP server answered at that address (Streamable HTTP is needed).");
		if (typeof err.code === "number" && err.code >= 300 && err.code < 400) {
			return new ToolServerError("refused", "The tool server sent us to another address, which is not followed.");
		}
		return new ToolServerError("unreachable", "The tool server answered with an error.");
	}
	if (err instanceof McpError) {
		// The server's own message is third-party text: a short, cleaned piece of it and no more.
		const said = clip(err.message.replace(/^MCP error -?\d+:\s*/, ""), 300);
		if (err.code === -32602 || err.code === -32601) return new ToolServerError("tool_missing", `The tool server refused the call: ${said}`);
		if (err.code === -32001) return new ToolServerError("timeout", "The tool server took too long to answer.");
		return new ToolServerError("protocol", `The tool server answered with an error: ${said}`);
	}
	return new ToolServerError("protocol", "The tool server did not answer the way an MCP server does.");
}

/** Connect, run `work`, close. Every request is under one deadline. */
async function withSession<T>(
	target: ToolServerTarget,
	deps: ToolServerNetDeps,
	defaultTimeoutMs: number,
	work: (client: Client, options: { timeout: number; maxTotalTimeout: number }) => Promise<T>,
): Promise<{ value: T; server: RemoteServerInfo }> {
	const timeoutMs = deps.timeoutMs ?? defaultTimeoutMs;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const guard = guardedFetch({
		signal: controller.signal,
		maxBytes: deps.maxBytes ?? TOOL_SERVER_MAX_RESPONSE_BYTES,
		credentials: { origin: new URL(target.url).origin, headers: target.headers },
		noStreamUrl: target.url,
		request: deps.request,
		plainHttp: deps.plainHttp,
	});
	const transport = new StreamableHTTPClientTransport(new URL(target.url), {
		fetch: guard.fetch,
		reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
	});
	// No capabilities: a server's request for sampling, elicitation or roots is refused by the SDK.
	const client = new Client({ name: "action-editor", version: "1.0.0" }, { capabilities: {} });
	// The deadline stops the requests themselves (the guard's signal). It is not handed to the SDK
	// as a request signal: aborting that on the way out would send the server a cancellation for
	// calls that had already finished.
	const options = { timeout: timeoutMs, maxTotalTimeout: timeoutMs };
	try {
		const value = await Promise.race([
			(async () => {
				await client.connect(transport, options);
				return work(client, options);
			})(),
			guard.failure,
		]);
		const version = client.getServerVersion();
		return { value, server: { name: clip(version?.name, 120) || null, version: clip(version?.version, 60) || null } };
	} catch (err) {
		throw asToolServerError(err, guard.seen, controller.signal.aborted);
	} finally {
		clearTimeout(timer);
		await transport.close().catch(() => {});
		controller.abort();
	}
}

/** A schema small enough to pass on, or the names of its top-level properties when it is not. */
function fitSchema(schema: unknown, max: number): { schema: unknown; truncated: boolean } {
	let json = "";
	try {
		json = JSON.stringify(schema ?? { type: "object" });
	} catch {
		json = "";
	}
	if (json && json.length <= max) return { schema: JSON.parse(json), truncated: false };
	const props = schema && typeof schema === "object" ? (schema as { properties?: unknown }).properties : null;
	const required = schema && typeof schema === "object" ? (schema as { required?: unknown }).required : null;
	return {
		schema: {
			type: "object",
			propertyNames: props && typeof props === "object" ? Object.keys(props as object).slice(0, 60).map((k) => clip(k, 80)) : [],
			required: Array.isArray(required) ? required.filter((r) => typeof r === "string").slice(0, 60) : [],
		},
		truncated: true,
	};
}

/** The server's tools: names, descriptions cut to size, and input schemas. `only` asks for one tool, with more room for its schema. */
export async function listRemoteTools(
	target: ToolServerTarget,
	deps: ToolServerNetDeps = {},
	only?: string,
): Promise<{ tools: RemoteTool[]; total: number; more: boolean; server: RemoteServerInfo }> {
	const { value, server } = await withSession(target, deps, TOOL_SERVER_LIST_TIMEOUT_MS, async (client, options) => {
		const tools: RemoteTool[] = [];
		let total = 0;
		let cursor: string | undefined;
		let more = false;
		for (let page = 0; page < MAX_LIST_PAGES; page++) {
			const result = await client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, ListToolsResultSchema, options);
			for (const tool of result.tools) {
				total += 1;
				const name = clip(tool.name, MAX_TOOL_NAME_CHARS);
				if (!name || name !== tool.name) continue;
				if (only && name !== only) continue;
				if (tools.length >= MAX_TOOLS_LISTED) {
					more = true;
					continue;
				}
				const fitted = fitSchema(tool.inputSchema, only ? MAX_ONE_SCHEMA_CHARS : MAX_SCHEMA_CHARS);
				tools.push({
					name,
					description: clip(tool.description, only ? MAX_DESCRIPTION_CHARS * 5 : MAX_DESCRIPTION_CHARS),
					inputSchema: fitted.schema,
					...(fitted.truncated ? { schemaTruncated: true } : {}),
					...(tool.annotations?.readOnlyHint === true ? { readOnly: true } : {}),
					...(tool.annotations?.destructiveHint === true ? { destructive: true } : {}),
				});
			}
			cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
			if (!cursor) break;
			if (page === MAX_LIST_PAGES - 1) more = true;
		}
		return { tools, total, more };
	});
	return { ...value, server };
}

const MEDIA_MIME = /^(image|audio)\/[a-z0-9.+-]+$/i;

function decodeBase64(data: unknown): Uint8Array | null {
	if (typeof data !== "string" || !data) return null;
	try {
		const buf = Buffer.from(data, "base64");
		return buf.byteLength > 0 ? new Uint8Array(buf) : null;
	} catch {
		return null;
	}
}

/** Only an https address is passed on as a link. */
function httpsLink(uri: unknown): string | null {
	if (typeof uri !== "string" || uri.length > 2000) return null;
	try {
		return new URL(uri).protocol === "https:" ? uri : null;
	} catch {
		return null;
	}
}

/** A tool's raw result as the data we pass on. Exported for the tests. */
export function shapeToolResult(raw: { content?: unknown; structuredContent?: unknown; isError?: unknown }): RemoteToolResult {
	const out: RemoteToolResult = { isError: raw.isError === true, text: "", links: [], embedded: [], truncated: false, omitted: [] };
	const parts: string[] = [];
	let room = MAX_RESULT_TEXT_CHARS;
	const addText = (value: unknown) => {
		const text = typeof value === "string" ? value.replace(/\0/g, "") : "";
		if (!text) return;
		if (room <= 0) {
			out.truncated = true;
			return;
		}
		if (text.length > room) out.truncated = true;
		parts.push(text.slice(0, room));
		room -= Math.min(text.length, room);
	};
	const addEmbedded = (mime: unknown, data: unknown) => {
		const type = typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
		const bytes = MEDIA_MIME.test(type) && type !== "image/svg+xml" ? decodeBase64(data) : null;
		if (!bytes) {
			out.omitted.push(type ? `embedded ${clip(type, 60)}` : "embedded data");
			out.truncated = true;
			return;
		}
		if (out.embedded.length >= MAX_EMBEDDED_FILES) {
			out.omitted.push(`embedded ${type}`);
			out.truncated = true;
			return;
		}
		out.embedded.push({ kind: type.startsWith("audio/") ? "audio" : "image", mime: type, bytes });
	};
	const addLink = (uri: unknown, name: unknown, mime: unknown) => {
		const link = httpsLink(uri);
		if (!link || out.links.length >= MAX_LINKS) {
			if (!link && typeof uri === "string") out.omitted.push("a link that is not https");
			return;
		}
		out.links.push({ uri: link, ...(clip(name, 200) ? { name: clip(name, 200) } : {}), ...(clip(mime, 100) ? { mime: clip(mime, 100) } : {}) });
	};

	const content = Array.isArray(raw.content) ? raw.content : [];
	if (content.length > MAX_CONTENT_ITEMS) out.truncated = true;
	for (const item of content.slice(0, MAX_CONTENT_ITEMS)) {
		if (!item || typeof item !== "object") continue;
		const c = item as Record<string, unknown>;
		if (c.type === "text") addText(c.text);
		else if (c.type === "image" || c.type === "audio") addEmbedded(c.mimeType, c.data);
		else if (c.type === "resource_link") addLink(c.uri, c.name ?? c.title, c.mimeType);
		else if (c.type === "resource" && c.resource && typeof c.resource === "object") {
			const r = c.resource as Record<string, unknown>;
			if (typeof r.text === "string") addText(r.text);
			else if (typeof r.blob === "string") addEmbedded(r.mimeType, r.blob);
			addLink(r.uri, undefined, r.mimeType);
		} else {
			out.omitted.push(`content of type ${clip(c.type, 40) || "unknown"}`);
			out.truncated = true;
		}
	}
	out.text = parts.join("\n\n");

	if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
		let json = "";
		try {
			json = JSON.stringify(raw.structuredContent);
		} catch {
			json = "";
		}
		if (json && json.length <= MAX_STRUCTURED_CHARS) out.structured = JSON.parse(json);
		else {
			out.omitted.push("structured content over the size limit");
			out.truncated = true;
		}
	}
	return out;
}

/** Call one tool. A tool's own failure (`isError`) is an answer, not an exception. */
export async function callRemoteTool(
	target: ToolServerTarget,
	call: { name: string; arguments: Record<string, unknown> },
	deps: ToolServerNetDeps = {},
): Promise<{ result: RemoteToolResult; server: RemoteServerInfo }> {
	const { value, server } = await withSession(target, deps, TOOL_SERVER_CALL_TIMEOUT_MS, async (client, options) => {
		// The plain request: no output-schema check, no task handling.
		const raw = await client.request({ method: "tools/call", params: { name: call.name, arguments: call.arguments } }, CallToolResultSchema, options);
		return shapeToolResult(raw as { content?: unknown; structuredContent?: unknown; isError?: unknown });
	});
	return { result: value, server };
}

/**
 * Ask the address, with no sign-in, how it wants to be signed in to. `oauth` when it answers
 * 401 the way the MCP authorization specification describes; the scope and the metadata
 * address from its `WWW-Authenticate` header come back when it sent them.
 */
export async function probeSignIn(
	url: string,
	deps: ToolServerNetDeps = {},
): Promise<{ needsSignIn: boolean; scope?: string; resourceMetadataUrl?: URL }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 20_000);
	const guard = guardedFetch({ signal: controller.signal, maxBytes: TOOL_SERVER_MAX_METADATA_BYTES, noStreamUrl: url, request: deps.request, maxRequests: 2 });
	try {
		const res = await guard.fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 0,
				method: "initialize",
				params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "action-editor", version: "1.0.0" } },
			}),
		});
		await res.body?.cancel().catch(() => {});
		if (res.status !== 401) return { needsSignIn: false };
		const params = extractWWWAuthenticateParams(res);
		return {
			needsSignIn: true,
			...(params.scope ? { scope: params.scope.slice(0, 500) } : {}),
			...(params.resourceMetadataUrl ? { resourceMetadataUrl: params.resourceMetadataUrl } : {}),
		};
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
