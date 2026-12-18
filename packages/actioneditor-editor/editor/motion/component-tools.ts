/**
 * Call a template-component MCP tool from the Motion section and the
 * graphics panel: the in-tab relay handler when one is mounted (the same
 * path lib/ai-director/run-mcp-tool.ts takes), else POST /api/mcp/invoke as
 * the signed-in account.
 */

import { getMcpRelayHandler } from "../../services/mcp-relay-client";

export interface ComponentToolResult {
	ok: boolean;
	result?: unknown;
	error?: string;
}

export async function callComponentTool(
	tool: string,
	args: Record<string, unknown>,
): Promise<ComponentToolResult> {
	const handler = getMcpRelayHandler(tool);
	if (handler) {
		try {
			return { ok: true, result: await handler(args, () => {}) };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}
	try {
		const res = await fetch("/api/mcp/invoke", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ tool, args }),
		});
		const data = (await res.json().catch(() => null)) as { error?: string; result?: unknown } | null;
		if (!res.ok) return { ok: false, error: data?.error || `${tool} failed (${res.status}).` };
		return { ok: true, result: data?.result };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}
