/**
 * lib/mcp/types.ts — Shared contract for MCP tools.
 *
 * One `ToolDef` list is consumed by:
 *   - the remote MCP server (app/api/mcp/route.ts), and
 *   - the in-app AI chat (AI Director, via the same registry).
 *
 * `runtime` decides where a tool executes:
 *   - "server": runs on the app's server via `handler` (DB / orchestration).
 *   - "browser": needs a live browser session (local LLM, WebCodecs render). The
 *     server dispatches these to a connected browser via the relay bus
 *     (lib/mcp/relay.ts); the browser runs them (packages/actioneditor-editor/services/
 *     mcp-relay-client.ts) and posts results back.
 *
 * MCP `inputSchema` is plain JSON Schema (what the wire protocol needs), so we
 * don't couple tool definitions to a specific zod major version.
 */

import type { getServiceSupabase } from "@/lib/supabase/service";

export type SupabaseService = ReturnType<typeof getServiceSupabase>;

export type ToolRuntime = "server" | "browser";

/** Minimal JSON Schema shape for a tool's input. */
export interface JsonSchema {
	type: "object";
	properties?: Record<string, unknown>;
	required?: string[];
	additionalProperties?: boolean;
	/** JSON Schema `description` on the object root, when a tool sets one. */
	description?: string;
}

/**
 * A JSON Schema node for a tool's OUTPUT. Per MCP SEP-2106, output schemas are
 * not restricted to an object root — arrays, primitives, and compositions are
 * all valid — so this is deliberately looser than `JsonSchema`.
 */
export interface JsonSchemaNode {
	type?:
		| "object"
		| "array"
		| "string"
		| "number"
		| "integer"
		| "boolean"
		| "null"
		| Array<"object" | "array" | "string" | "number" | "integer" | "boolean" | "null">;
	properties?: Record<string, JsonSchemaNode>;
	required?: string[];
	items?: JsonSchemaNode;
	additionalProperties?: boolean | JsonSchemaNode;
	enum?: unknown[];
	description?: string;
	nullable?: boolean;
	anyOf?: JsonSchemaNode[];
	oneOf?: JsonSchemaNode[];
	allOf?: JsonSchemaNode[];
	[key: string]: unknown;
}

/**
 * Shared schema for the `nextStep` workflow hint (mirrors `McpNextStep` in
 * lib/mcp/workflow.ts). Attached as an optional property on the output schemas
 * of tools that chain publish/clip workflows so strict validation permits it.
 */
export const NEXT_STEP_SCHEMA: JsonSchemaNode = {
	type: "object",
	description:
		"Workflow chaining hint — the next tool to call. Follow it to continue a publish/clip pipeline.",
	properties: {
		workflow: { type: "string" },
		step: { type: "number" },
		label: { type: "string" },
		tool: { type: "string" },
		args: { type: "object", additionalProperties: true },
		remaining: { type: "string" },
		workflowDoc: { type: "string" },
		/** A question the agent should ask the user before calling `tool`. */
		askUser: { type: "string" },
		/** Other valid tools the agent may pick instead of `tool`. */
		alternatives: {
			type: "array",
			items: {
				type: "object",
				properties: {
					tool: { type: "string" },
					label: { type: "string" },
					args: { type: "object", additionalProperties: true },
				},
				required: ["tool", "label"],
			},
		},
	},
	required: ["workflow", "step", "label", "args"],
};

/**
 * Shape returned by the relay for a browser tool that hasn't finished within
 * the synchronous hold window (see lib/mcp/relay.ts → RunningJobHandle). ANY
 * browser-runtime tool can return this instead of its final result, so their
 * output schemas are `anyOf: [<result>, RUNNING_JOB_SCHEMA]`. Poll
 * mcp_job_status with the jobId to get the final result.
 */
export const RUNNING_JOB_SCHEMA: JsonSchemaNode = {
	type: "object",
	description: "A job still running. Poll mcp_job_status with jobId until done.",
	properties: {
		status: { type: "string", enum: ["running"] },
		jobId: { type: "string" },
		progress: { type: ["object", "null"], additionalProperties: true },
		note: { type: "string" },
		nextStep: NEXT_STEP_SCHEMA,
	},
	required: ["status", "jobId"],
};

/** Context handed to a server-runtime tool handler. */
export interface McpToolContext {
	/** Internal users.id resolved from the API key (or the cookie for the chat). */
	userId: string;
	supabase: SupabaseService;
	/**
	 * Run another tool from inside a handler, with the same validation,
	 * browser relay and catalog checks a client call gets. Macro tools in
	 * lib/mcp/tools/guided.ts compose primitives through this. Absent when a
	 * handler is called outside the MCP route (the in-app Director).
	 */
	invoke?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
	/**
	 * Holds the function open for work that outlives the response. Set only on a
	 * client's own call, so a tool may then answer with a poll handle.
	 */
	keepRunning?: (work: Promise<unknown>) => void;
	/** Which catalog this connection sees (full | guided). */
	catalog?: "full" | "guided";
}

export class McpToolError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "McpToolError";
		this.status = status;
	}
}

/** MCP resources/list descriptor. */
export interface McpResourceDescriptor {
	uri: string;
	name: string;
	description?: string;
	mimeType?: string;
}

/** MCP resources/read payload. */
export interface McpResourceReadResult {
	contents: Array<{
		uri: string;
		mimeType?: string;
		text?: string;
	}>;
}

export interface ToolDef {
	name: string;
	description: string;
	runtime: ToolRuntime;
	inputSchema: JsonSchema;
	/**
	 * JSON Schema describing the tool's structured result. Advertised in
	 * `tools/list` and enforced against `structuredContent` at runtime. Keep
	 * schemas permissive (no `additionalProperties: false`) so injected fields
	 * like `nextStep` never trip validation.
	 */
	outputSchema?: JsonSchemaNode;
	/**
	 * Browser-runtime tools whose work can outlast a single serverless
	 * invocation (multi-minute renders). These are dispatched "handle-first":
	 * the relay returns `{ status: "running", jobId }` as soon as the browser
	 * claims the job instead of holding the HTTP connection to completion, so
	 * the caller polls `mcp_job_status`. Ignored for server-runtime tools.
	 */
	longRunning?: boolean;
	/** Present for server-runtime tools; browser tools are relayed instead. */
	handler?: (
		args: Record<string, unknown>,
		ctx: McpToolContext,
	) => Promise<unknown>;
}

// ─── Tiny arg readers (avoid a zod dependency on the wire) ────────────────────

export function reqString(
	args: Record<string, unknown>,
	key: string,
): string {
	const v = args[key];
	if (typeof v !== "string" || v.trim() === "") {
		throw new McpToolError(`"${key}" (string) is required`);
	}
	return v;
}

export function optString(
	args: Record<string, unknown>,
	key: string,
): string | undefined {
	const v = args[key];
	return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/**
 * Like `optString`, but `""` is kept. A cleared narration or end still is a
 * real value — collapsing it to `undefined` made regenerate fall back to the
 * previous take.
 */
export function optFieldString(
	args: Record<string, unknown>,
	key: string,
): string | undefined {
	const v = args[key];
	return typeof v === "string" ? v.trim() : undefined;
}

export function optNumber(
	args: Record<string, unknown>,
	key: string,
): number | undefined {
	const v = args[key];
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
		return Number(v);
	}
	return undefined;
}

export function optBool(
	args: Record<string, unknown>,
	key: string,
): boolean | undefined {
	const v = args[key];
	if (typeof v === "boolean") return v;
	if (typeof v === "string") {
		if (["true", "1", "yes"].includes(v.toLowerCase())) return true;
		if (["false", "0", "no"].includes(v.toLowerCase())) return false;
	}
	return undefined;
}
