/**
 * lib/mcp/call-log.ts — One row per tools/call and resources/read.
 *
 * What it answers: which argument fields fail validation most (the next schema
 * fix), which client retries the same call (its model is not reading the
 * result), how many bytes each tool's result costs, and which skills get
 * read. Fire-and-forget: a logging failure never fails the call.
 */

import { createHash } from "node:crypto";
import type { SupabaseService } from "./types";

export interface ToolCallLogRow {
	userId: string;
	keyId: string | null;
	clientId: string;
	userAgent: string | null;
	catalog: string;
	tool: string;
	/** ok | corrected | rejected — what validate-args decided. */
	validation: "ok" | "corrected" | "rejected";
	corrections?: unknown;
	problems?: string[];
	ok: boolean;
	isError: boolean;
	bytesIn: number;
	bytesOut: number;
	durationMs: number;
	argsHash: string;
}

export function hashArgs(tool: string, args: unknown): string {
	return createHash("sha256")
		.update(`${tool}\n${JSON.stringify(args ?? {})}`)
		.digest("hex")
		.slice(0, 24);
}

export function logToolCall(
	supabase: SupabaseService,
	row: ToolCallLogRow,
): void {
	if (process.env.MCP_CALL_LOG === "0") return;
	void supabase
		.from("mcp_tool_calls")
		.insert({
			user_id: row.userId,
			key_id: row.keyId,
			client_id: row.clientId.slice(0, 120),
			user_agent: row.userAgent?.slice(0, 200) ?? null,
			catalog: row.catalog,
			tool: row.tool,
			validation: row.validation,
			corrections: row.corrections ?? null,
			problems: row.problems ?? null,
			ok: row.ok,
			is_error: row.isError,
			bytes_in: row.bytesIn,
			bytes_out: row.bytesOut,
			duration_ms: row.durationMs,
			args_hash: row.argsHash,
		})
		.then(({ error }) => {
			if (error) console.warn("[mcp] call log insert failed:", error.message);
		});
}
