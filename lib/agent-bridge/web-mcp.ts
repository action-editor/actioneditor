/**
 * The editor's tools offered to an AI agent in the same browser (WebMCP).
 *
 * Where the browser has `document.modelContext`, the page registers the short
 * list of editor tools on it and the browser's own agent can call them. No
 * program to install and nothing of ours in between: the call goes from the
 * browser to this page. A browser without the API gets nothing registered;
 * there the page has the tools under a name of its own (page-tools.ts, which
 * also asks the person before the first call, whichever way it came).
 *
 * The API is Chrome's, in an origin trial when this was written (tried out on
 * Chrome 159, 2027-01-01): registerTool(tool, { signal }), where aborting the
 * signal takes the tool away again and `execute(args, { signal })` answers with
 * a string. On a site the trial is switched on by its token, which the owner
 * pastes into /admin → Site (lib/site/origin-trial.ts). Chrome means to take
 * that form out in version 166 and to give every site another one before, named
 * `window.toolManager`. Chrome 159 did not have that yet, so it is used as its
 * specification of 2026-12-29 describes it (webmachinelearning.github.io/webmcp).
 *
 * A download question is not passed on here: the agent shares the person's
 * screen, so the question in the tab is the one they answer.
 *
 * Browser only. Nothing here makes a request.
 */

import { shortDescription } from "./page-tools-text";
import type { AgentTool } from "./protocol";
import { type AgentToolOutcome, type AgentToolSettings, agentToolCatalog, runGuestAgentTool } from "./run-tool";

interface ModelContextTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	execute: (args: unknown, extra?: { signal?: AbortSignal }) => Promise<string>;
}

export interface ModelContextLike {
	registerTool: (tool: ModelContextTool, options?: { signal?: AbortSignal }) => unknown;
}

/** `window.toolManager`: what an AI reads of a tool is in an object of its own, and its signal is part of it. */
interface ToolManagerLike {
	registerTool: (tool: unknown) => unknown;
}

/** The browser's tool registry, or null where there is none. Chrome moved it from navigator to document, and renames it next. */
export function modelContextOf(scope: { document?: unknown; navigator?: unknown; toolManager?: unknown } = globalThis as never): ModelContextLike | null {
	for (const holder of [scope.document, scope.navigator]) {
		const ctx = (holder as { modelContext?: unknown } | undefined)?.modelContext as ModelContextLike | undefined;
		if (ctx && typeof ctx.registerTool === "function") return ctx;
	}
	const manager = scope.toolManager as ToolManagerLike | undefined;
	if (!manager || typeof manager.registerTool !== "function") return null;
	return {
		registerTool: ({ description, inputSchema, ...tool }, options) =>
			manager.registerTool({ ...tool, ...options, naturalLanguageProperties: { description, inputSchema, outputSchema: { type: "string" } } }),
	};
}

export function webMcpSupported(): boolean {
	return typeof document !== "undefined" && modelContextOf() !== null;
}

/** A picture cannot ride in the string a tool answers with; the agent can see the editor instead. */
function resultText(outcome: Extract<AgentToolOutcome, { ok: true }>): string {
	const { result } = outcome;
	if (typeof result === "string") return result;
	if (result && typeof result === "object" && !Array.isArray(result)) {
		const fields: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
			fields[key] = typeof value === "string" && value.startsWith("data:") ? "(a picture; it is on screen in the editor)" : value;
		}
		return JSON.stringify(fields);
	}
	return JSON.stringify(result ?? null);
}

export interface WebMcpDeps {
	context: ModelContextLike | null;
	catalog: (settings: AgentToolSettings) => Promise<AgentTool[]>;
	runTool: typeof runGuestAgentTool;
}

/** As long as Chrome says a tool's description should be (developer.chrome.com/docs/ai/webmcp/secure-tools). */
const DESCRIPTION_MAX = 500;

/**
 * Register the short list of tools, until the signal is aborted. Resolves with
 * how many were registered, none where the browser has no registry. A name can
 * be there once only: abort the last list before the next one is registered.
 */
export async function registerWebMcpTools(
	settings: () => AgentToolSettings,
	until: AbortSignal,
	overrides: Partial<WebMcpDeps> = {},
): Promise<number> {
	const deps: WebMcpDeps = {
		context: "context" in overrides ? (overrides.context ?? null) : modelContextOf(),
		catalog: overrides.catalog ?? agentToolCatalog,
		runTool: overrides.runTool ?? runGuestAgentTool,
	};
	const ctx = deps.context;
	if (!ctx) return 0;
	const tools = (await deps.catalog(settings())).filter((t) => t.core);
	let count = 0;
	for (const tool of tools) {
		if (until.aborted) break;
		try {
			await ctx.registerTool(
				{
					name: tool.name,
					description: shortDescription(tool.description, DESCRIPTION_MAX),
					inputSchema: { type: "object", ...(tool.inputSchema as Record<string, unknown>) },
					execute: async (args, extra) => {
						const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
						// The question about a download stays in the tab, where the person and the agent both see it.
						const outcome = await deps.runTool(tool.name, input, {
							settings: { ...settings(), aiMayApprove: false },
							...(extra?.signal ? { signal: extra.signal } : {}),
						});
						// Of a tool that throws, Chrome says only that it failed: why is part of the answer.
						return outcome.ok ? resultText(outcome) : JSON.stringify({ ok: false, error: outcome.error });
					},
				},
				{ signal: until },
			);
			count += 1;
		} catch {
			// A name the browser will not take, or a registry that changed shape: the rest still register.
		}
	}
	return count;
}
