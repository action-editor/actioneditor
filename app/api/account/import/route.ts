import type { AppRequest } from "@/src/web/http";
import { AccountImportError, importAccountRows } from "@/lib/account/import/write";
import { getInternalUser } from "@/lib/rss/http";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/account/import   { section, rows }
 *
 * Import → a file's records from an account on our server, written back to
 * the signed-in account a batch at a time. Only the sections in
 * lib/account/import/sections.ts, and every row is saved as the caller's:
 * a row of another account's is skipped, never changed.
 */

export const maxDuration = 60;

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { section?: unknown; rows?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const section = typeof body.section === "string" ? body.section.trim() : "";
	try {
		const result = await importAccountRows(getServiceSupabase(), userId, section, body.rows);
		return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
	} catch (e) {
		if (e instanceof AccountImportError) return Response.json({ error: e.message }, { status: 400 });
		console.error("[account/import]", section, e instanceof Error ? e.message : e);
		return Response.json({ error: "That part of the file could not be saved." }, { status: 500 });
	}
}
