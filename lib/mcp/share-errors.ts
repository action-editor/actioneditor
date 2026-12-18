import type { SupabaseClient } from "@supabase/supabase-js";
import { McpToolError } from "@/lib/mcp/types";
import {
	type PgLikeError,
	type RevokeResult,
	revokeCollaborator,
	type ShareTableSpec,
	shareDbError,
} from "@/lib/share/revoke";

/** A share-table database error as an McpToolError with a readable message, never raw Postgres text. */
export function shareMcpError(error: PgLikeError, entity: string, by?: "email" | "id"): McpToolError {
	const mapped = shareDbError(error, { entity, by });
	if (mapped.status >= 500) console.error(`[share] ${entity}:`, error?.code, error?.message);
	return new McpToolError(mapped.error, mapped.status);
}

/** revokeCollaborator for a tool: throws a readable McpToolError on failure. */
export async function revokeOrThrow(
	supabase: SupabaseClient,
	spec: ShareTableSpec,
	entityId: string,
	target: unknown,
): Promise<Extract<RevokeResult, { ok: true }>> {
	const out = await revokeCollaborator(supabase, spec, entityId, target);
	if (!out.ok) throw new McpToolError(out.error, out.status);
	return out;
}
