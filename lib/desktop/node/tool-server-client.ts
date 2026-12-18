/**
 * The desktop app as an MCP client for a tool server.
 *
 * Two things that already exist are joined here, and nothing is written twice:
 *
 * - **The protocol** is lib/tool-servers/client.ts, the client the site uses
 *   for a signed-in person's own tool servers: Streamable HTTP through the MCP
 *   SDK, `initialize`, the session id, `tools/list` and `tools/call`, an
 *   answer that is JSON or an event stream, no capabilities offered to the
 *   server, no listening stream, and every answer cut to a size a model can
 *   read.
 * - **The network** is the plugin fetch engine (./plugin-fetch.ts). Each
 *   request the protocol makes is handed to it under the tool server's own
 *   plugin id, so the same rules decide it as decide a plugin's `fetch`: the
 *   address must be one the manifest names and the person approved, asked of
 *   the main process's own list for the first address and every redirect; a
 *   named host must not resolve to this computer or a private network; no
 *   cookies; a time and a size limit. The bearer key is written into the
 *   request as `{{secret:<name>}}` and filled in by the engine for that
 *   server's address alone, and the engine takes it out of every log line,
 *   error and answer.
 *
 * Plain http is allowed by the protocol's guard only for the two kinds of
 * address the engine itself allows it for: a program on this computer and a
 * device on the home network (D26).
 *
 * Out, on purpose: starting a program (stdio), and OAuth. The site's OAuth
 * code needs a redirect address on the site and the account's own store; a
 * server that wants a sign-in answers 401 here and the person is told so.
 *
 * Node only, no Electron: desktop/src/tool-servers.ts gives it the engine.
 * Tested in test/plugin-tool-server-client.test.ts against a server on this
 * computer.
 */
import { callRemoteTool, listRemoteTools, type RemoteServerInfo, type RemoteTool, type RemoteToolResult, type ToolServerNetDeps } from "../../tool-servers/client";
import { type PublicRequest, ToolServerError } from "../../tool-servers/net";
import { networkTargetOf, type PluginMcpServer } from "../plugin-manifest";
import type { PluginFetchAnswer, PluginFetchOwnLimits } from "./plugin-fetch";

/** How long connecting and listing may take, and one tool call. Both end in a sentence, never a wait without end. */
export const TOOL_SERVER_CLIENT_LIMITS = {
	listMs: 20_000,
	callMs: 60_000,
	/** One answer from the server. A tool's answer is read by a model: this is far more than it will be shown. */
	maxResponseBytes: 8 * 1024 * 1024,
} as const;

/** The engine's `fetch`, or a stand-in for it. */
export type ToolServerFetch = (id: string, request: unknown, own?: PluginFetchOwnLimits) => Promise<PluginFetchAnswer>;

/** Statuses an answer with a body cannot have. */
const NULL_BODY = new Set([101, 204, 205, 304]);

/** The engine's words are about "this plugin". Here the plugin is a tool server. */
function serverWords(text: string): string {
	return text.replace(/\bThis plugin\b/g, "This tool server").replace(/\bThat plugin\b/g, "That tool server").replace(/\ba plugin's request\b/g, "the app");
}

function failure(answer: Extract<PluginFetchAnswer, { ok: false }>): ToolServerError {
	if (answer.code === "timeout") return new ToolServerError("timeout", "The tool server took too long to answer.");
	if (answer.code === "too_large") return new ToolServerError("too_large", "The tool server's answer was too large to read.");
	if (answer.code === "refused") return new ToolServerError("refused", serverWords(answer.error));
	// The engine says what went wrong underneath in brackets (ECONNREFUSED): a person needs the sentence, not the code.
	if (answer.error.startsWith("The request could not be made")) {
		return new ToolServerError("unreachable", "The tool server could not be reached. Check that it is running and that its address is right.");
	}
	return new ToolServerError("unreachable", serverWords(answer.error));
}

/**
 * One request of the protocol, made by the engine for the tool server `id`.
 * What the engine refuses comes back as a `ToolServerError` with its
 * sentence; what the server answers comes back whole, as a `Response` the
 * SDK reads (JSON, or an event stream that has ended).
 */
export function toolServerRequest(fetch: ToolServerFetch, id: string, own: PluginFetchOwnLimits): PublicRequest {
	return async (url, init = {}) => {
		init.signal?.throwIfAborted();
		const body = init.body === undefined ? null : typeof init.body === "string" ? { kind: "text", text: init.body } : { kind: "bytes", bytes: init.body };
		const asked = fetch(id, { url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body }, own);
		const answer = init.signal
			? await Promise.race([
					asked,
					new Promise<never>((_, reject) => {
						init.signal?.addEventListener("abort", () => reject(new ToolServerError("timeout", "The tool server took too long to answer.")), { once: true });
					}),
				])
			: await asked;
		if (!answer.ok) throw failure(answer);
		if (answer.status < 200 || answer.status > 599) throw new ToolServerError("protocol", "The tool server did not answer the way an MCP server does.");
		const headers = new Headers();
		for (const [name, value] of Object.entries(answer.headers)) {
			// The body is already whole and decoded: its length and coding on the wire no longer describe it.
			if (name === "content-length" || name === "content-encoding" || name === "transfer-encoding") continue;
			try {
				headers.set(name, value);
			} catch {
				/* a header a Response cannot hold is not one the protocol reads */
			}
		}
		const empty = NULL_BODY.has(answer.status) || answer.body.byteLength === 0;
		// A copy with its own buffer: a `Response` takes it as its body.
		return new Response(empty ? null : new Uint8Array(answer.body), { status: answer.status, headers });
	};
}

/** Whether the protocol's guard may let a plain-http address through to the engine: only the two kinds the engine allows. */
export function isLocalOrLanHttp(url: URL): boolean {
	const target = networkTargetOf(url);
	return target !== null && target.kind !== "host";
}

function target(server: PluginMcpServer): { url: string; headers: Record<string, string> } {
	// Not the key: its name. The engine fills it in for this address, and only when the manifest says it may go there.
	return { url: server.url, headers: server.secret ? { authorization: `Bearer {{secret:${server.secret}}}` } : {} };
}

function deps(fetch: ToolServerFetch, id: string, timeoutMs: number): ToolServerNetDeps {
	return {
		request: toolServerRequest(fetch, id, { timeoutMs, maxResponseBytes: TOOL_SERVER_CLIENT_LIMITS.maxResponseBytes }),
		plainHttp: isLocalOrLanHttp,
		timeoutMs,
		maxBytes: TOOL_SERVER_CLIENT_LIMITS.maxResponseBytes,
	};
}

/** Connect and ask the server what tools it has. Throws `ToolServerError`. */
export function listToolServerTools(
	fetch: ToolServerFetch,
	id: string,
	server: PluginMcpServer,
	timeoutMs: number = TOOL_SERVER_CLIENT_LIMITS.listMs,
): Promise<{ tools: RemoteTool[]; total: number; more: boolean; server: RemoteServerInfo }> {
	return listRemoteTools(target(server), deps(fetch, id, timeoutMs));
}

/** Connect and call one tool. A tool's own failure is an answer; a server that cannot be asked throws `ToolServerError`. */
export function callToolServerTool(
	fetch: ToolServerFetch,
	id: string,
	server: PluginMcpServer,
	call: { name: string; arguments: Record<string, unknown> },
	timeoutMs: number = TOOL_SERVER_CLIENT_LIMITS.callMs,
): Promise<{ result: RemoteToolResult; server: RemoteServerInfo }> {
	return callRemoteTool(target(server), call, deps(fetch, id, timeoutMs));
}

/**
 * Why a tool server could not be asked, as one sentence for the Plugins tab
 * and the chat. `hasKey`: its manifest declares a key.
 */
export function toolServerFailureText(err: unknown, hasKey: boolean): string {
	if (!(err instanceof ToolServerError)) return "The tool server did not answer the way an MCP server does.";
	if (err.code === "unauthorized") {
		return hasKey
			? "The tool server did not accept the key. Enter it again under Keys."
			: "The tool server asks for a sign-in. If it gave you a key, remove it here and add it again with “It needs a key” ticked. Signing in through a browser is not supported yet.";
	}
	return err.message;
}
