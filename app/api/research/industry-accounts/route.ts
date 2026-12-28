import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { findIndustryAccounts, industryAccounts } from "@/lib/business/lookup";
import { SiteAiError } from "@/lib/site-ai";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * An industry's top accounts in an area ("world", or a place's id), kept for everyone.
 *
 * GET  ?industry=&area= → { accounts, searched }: what is kept; nothing is looked up
 * POST { industry, area, more? } → the same, after Claude has looked if nobody had yet; with `more`,
 *      after it has looked for others to add to what is kept
 */
const valid = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9/-]{1,200}$/.test(value);

export async function GET(request: AppRequest) {
	if (!(await getCookieUserId())) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = new URL(request.url).searchParams;
	const industry = q.get("industry");
	const area = q.get("area");
	if (!valid(industry) || !valid(area)) return Response.json({ error: "Name an industry and an area." }, { status: 400 });
	return Response.json(await industryAccounts(getServiceSupabase(), industry, area));
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { industry?: unknown; area?: unknown; more?: unknown } | null;
	if (!valid(body?.industry) || !valid(body?.area)) return Response.json({ error: "Name an industry and an area." }, { status: 400 });
	const db = getServiceSupabase();
	try {
		await findIndustryAccounts(db, userId, body.industry, body.area, body.more === true);
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		console.warn("[business] account search failed:", err instanceof Error ? err.message : err);
		return Response.json({ error: "The search did not finish." }, { status: 502 });
	}
	return Response.json(await industryAccounts(db, body.industry, body.area));
}
