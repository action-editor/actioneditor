/**
 * The bridge as an MCP server: tools/list and tools/call answered from the
 * bridge core, whatever carries them (stdio in bridge/, HTTP in the desktop
 * app). A client that can ask the person a question in its own window is used
 * for the download question; any other gets the question in the tool's answer.
 * Node only.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentBridgeCore, CallContext } from "../bridge-core";
import type { DownloadQuestion } from "../protocol";

export const BRIDGE_INSTRUCTIONS =
	"This drives the Action Editor video editor open in the person's own browser, with no account: every tool runs in their browser tab on their computer. Call editor_connect first; it opens a link and the person presses Allow once. Then start with editor_state. A result with askUser carries a question for the person (for example, whether to download an AI model): ask it, and on a yes call retry.tool with retry.args. A tool that answers that it needs a free account cannot run without one; say so rather than retrying.";

/** What answers tools/list and tools/call: the bridge core, or the core behind something (node/http-mcp.ts). */
export type McpToolHost = Pick<AgentBridgeCore, "listTools" | "callTool" | "onToolsChanged">;

export interface BridgeMcpServerOptions {
	name?: string;
	instructions?: string;
	/** False where no notice can reach the client (one request, one answer). */
	listChanged?: boolean;
}

export function createBridgeMcpServer(core: McpToolHost, version: string, opts: BridgeMcpServerOptions = {}): Server {
	const listChanged = opts.listChanged !== false;
	const server = new Server(
		{ name: opts.name ?? "action-editor-guest", version },
		{ capabilities: { tools: { listChanged } }, instructions: opts.instructions ?? BRIDGE_INSTRUCTIONS },
	);

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: core.listTools() }));

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const progressToken = request.params._meta?.progressToken;
		let step = 0;
		const ctx: CallContext = {
			signal: extra.signal,
			...(progressToken === undefined
				? {}
				: {
						onProgress: (p) => {
							step += 1;
							void extra
								.sendNotification({
									method: "notifications/progress",
									params: { progressToken, progress: step, ...(p.message ? { message: p.message } : {}) },
								})
								.catch(() => undefined);
						},
					}),
			...(server.getClientCapabilities()?.elicitation ? { elicit: (q: DownloadQuestion) => elicitDownload(server, q) } : {}),
		};
		const result = await core.callTool(request.params.name, request.params.arguments ?? {}, ctx);
		return { ...result };
	});

	if (listChanged) {
		const off = core.onToolsChanged(() => {
			void server.sendToolListChanged().catch(() => undefined);
		});
		server.onclose = off;
	}

	return server;
}

/** The person's yes or no in the client's own window; null when the client did not carry the question. */
async function elicitDownload(server: Server, question: DownloadQuestion): Promise<boolean | null> {
	try {
		const answer = await server.elicitInput({
			message: question.text,
			requestedSchema: {
				type: "object",
				properties: {
					download: {
						type: "boolean",
						title: `Download ${question.label}`,
						description: "Yes downloads it to this computer once. No leaves it and the step that needed it does not run.",
						default: false,
					},
				},
				required: ["download"],
			},
		});
		if (answer.action === "accept") return answer.content?.download === true;
		return false;
	} catch {
		return null;
	}
}
