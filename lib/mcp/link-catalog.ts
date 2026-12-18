import { GUIDED_TOOL_NAMES } from "./guided-names";

/**
 * Which tool surface a connection sees.
 *
 *   full    — every tool the account is entitled to (default).
 *   guided  — the macro tools in lib/mcp/tools/guided.ts plus ~30 primitives:
 *             for small models and for clients that cap the tool count (the
 *             OpenAI API rejects more than 128). Chosen per connection with
 *             `?catalog=guided` on the MCP URL.
 *
 * (A links-only catalog for f(Redirect)-only accounts was removed with AE's
 * own copy of the link service; fRedirect has its own MCP server.)
 */
export type McpCatalog = "full" | "guided";

export function allowMcpTool(catalog: McpCatalog, name: string): boolean {
	if (catalog === "full") return true;
	return GUIDED_TOOL_NAMES.has(name);
}

/** What the connection asked for: `guided`, or the full catalog. */
export function resolveCatalog(requested: string | null | undefined): McpCatalog {
	return requested?.trim().toLowerCase() === "guided" ? "guided" : "full";
}

/** The `?catalog=` value on the MCP URL, when present. */
export function requestedCatalog(request: Request): string | null {
	try {
		return new URL(request.url).searchParams.get("catalog");
	} catch {
		return null;
	}
}
