import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { addPlatform } from "@/lib/pages/plan-store";
import { NOT_YOURS, planAccess } from "@/lib/pages/plan-access";
import { getServiceSupabase } from "@/lib/supabase/service";

interface RouteContext {
	params: Promise<{ planId: string }>;
}

/**
 * POST /api/plan/:planId/platforms
 *
 * Public. Anyone with the URL can add a new platform profile to the plan.
 * Body: { name: string, followers?: number }. A signed-in caller is recorded
 * as the creator.
 */
export async function POST(request: AppRequest, { params }: RouteContext) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	let body: { name?: unknown; followers?: unknown };
	try {
		body = (await request.json()) as { name?: unknown; followers?: unknown };
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const name =
		typeof body.name === "string" && body.name.trim().length > 0
			? body.name.trim().slice(0, 64)
			: null;
	if (!name) return Response.json({ error: "name is required" }, { status: 400 });

	const followers =
		body.followers === undefined || body.followers === null
			? 0
			: Math.max(0, Math.floor(Number(body.followers) || 0));

	const supabase = getServiceSupabase();

	// Ensure plan exists so we don't insert an orphan FK row.
	const access = await planAccess(supabase, parsed.id, readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) ?? null);
	if (!access) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (!access.edit) return Response.json({ error: NOT_YOURS }, { status: 403 });
	const pageId = access.page.id;

	// Attribution: a signed-in caller is linked to the row.
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);

	// Compute next position so newly added profiles always go to the end.
	try {
		const row = await addPlatform(supabase, parsed.id, pageId, { name, followers, userId: userId ?? null });
		return Response.json(row, { status: 201 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Insert failed" }, { status: 500 });
	}
}
