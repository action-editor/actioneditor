import type { AppRequest } from "@/src/web/http";
import type { SharedPlan } from "@/lib/business/client-plan";
import { planResearch } from "@/lib/business/client-plan-store";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { PROMOTION_KIND, sanitizePageBlocks } from "@/lib/pages/kinds";
import { NOT_YOURS, planAccess } from "@/lib/pages/plan-access";
import { updatePlanPage } from "@/lib/pages/plan-store";
import { PageInputError } from "@/lib/pages/types";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { getServiceSupabase } from "@/lib/supabase/service";
import { clientIp } from "@/lib/util/client-ip";

/** As JSON with every object's keys in order: the database keeps them in an order of its own. */
const sorted = (value: unknown): string =>
	JSON.stringify(value, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/**
 * PUT /api/plan/:planId/page: how the plan's page is made, by whoever may edit the plan
 * (lib/pages/plan-access.ts).
 *
 * { blocks, before } the page's blocks (null: the site's layout again). `before`: the blocks it had
 *   when the editor was opened; 409 when someone changed them since.
 * { locked } its maker alone: whether only they edit it.
 * { research } a client of the caller's (Research → Clients) whose research its blocks show, or null.
 */
export async function PUT(request: AppRequest, { params }: { params: Promise<{ planId: string }> }) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object") return Response.json({ error: "Invalid JSON" }, { status: 400 });
	if (guestCheckoutRateLimited(`plan-page:${clientIp(request.headers) ?? "unknown"}`, Date.now(), 60)) {
		return Response.json({ error: "Too many changes. Wait a few minutes." }, { status: 429 });
	}
	const db = getServiceSupabase();
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) ?? null;
	const access = await planAccess(db, parsed.id, userId);
	if (!access) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (!access.edit) return Response.json({ error: NOT_YOURS }, { status: 403 });

	let plan: SharedPlan | undefined;
	const change: Parameters<typeof updatePlanPage>[2] = {};
	if (body.blocks !== undefined) {
		if (!userId && (await promotionVisitorRules()).build === false) return Response.json({ error: "Sign in to change this page." }, { status: 401 });
		if (sorted(body.before ?? null) !== sorted(access.page.blocks)) return Response.json({ error: "Someone changed this page.", conflict: true }, { status: 409 });
		try {
			const blocks = body.blocks === null ? [] : sanitizePageBlocks(PROMOTION_KIND, body.blocks);
			change.blocks = blocks.length ? blocks : null;
		} catch (e) {
			if (e instanceof PageInputError) return Response.json({ error: e.message }, { status: 400 });
			throw e;
		}
	}
	if (typeof body.locked === "boolean") {
		if (!access.mine) return Response.json({ error: NOT_YOURS }, { status: 403 });
		change.locked = body.locked;
	}
	if (body.research === null) change.research = null;
	else if (body.research !== undefined) {
		const id = typeof body.research === "string" && /^[0-9a-f-]{36}$/i.test(body.research) ? body.research : null;
		const found = id ? await planResearch(db, id) : null;
		if (found?.ownerId !== userId || !userId) return Response.json({ error: "Not research of yours." }, { status: 403 });
		change.research = id;
		plan = found.plan;
	}
	await updatePlanPage(db, parsed.id, change);
	return Response.json({ ...change, plan });
}
