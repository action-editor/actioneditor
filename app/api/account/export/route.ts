import type { AppRequest } from "@/src/web/http";
import { accountSectionList, readAccountSection } from "@/lib/account/export/read";
import { accountSection } from "@/lib/account/export/sections";
import { getInternalUser } from "@/lib/rss/http";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/account/export                     the sections an export holds
 * GET /api/account/export?section=&cursor=    one page of one section
 *
 * "Export my data": everything saved under the signed-in account, a page at
 * a time, for the browser to zip (lib/account/export/sections.ts says what a
 * section is and what is left out). Only ever the caller's own rows.
 */

export const maxDuration = 60;

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const headers = { "Cache-Control": "private, no-store" };
	const name = (request.nextUrl.searchParams.get("section") ?? "").trim();
	if (!name) return Response.json({ sections: accountSectionList() }, { headers });
	if (!accountSection(name)) return Response.json({ error: "Unknown section" }, { status: 400 });
	try {
		const page = await readAccountSection(getServiceSupabase(), userId, name, request.nextUrl.searchParams.get("cursor") ?? "");
		return Response.json(page, { headers });
	} catch (e) {
		console.error("[account/export]", name, e instanceof Error ? e.message : e);
		return Response.json({ error: "That part of your data could not be read." }, { status: 500 });
	}
}
