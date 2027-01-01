import type { AppRequest } from "@/src/web/http";
import { isSiteOwner, planPackages } from "@/lib/business/client-plan-store";
import { planSums } from "@/lib/pages/estimate";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { PROMOTION_KIND, sanitizePageBlocks } from "@/lib/pages/kinds";
import { PlanLinkError, renamePlanPage } from "@/lib/pages/pipeline-plan";
import { NOT_YOURS, openPlan } from "@/lib/pages/plan-access";
import { APPROVERS } from "@/lib/pages/plan-items";
import { claims, hashPassword, PASSWORD_MAX } from "@/lib/pages/plan-passes";
import { PLAN_STAGES, planTerms, productId } from "@/lib/pages/plan-stage";
import { type PlanPageChange, updatePlanPage } from "@/lib/pages/plan-store";
import { PageInputError } from "@/lib/pages/types";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { clientIp } from "@/lib/util/client-ip";

/** As JSON with every object's keys in order: the database keeps them in an order of its own. */
const sorted = (value: unknown): string =>
	JSON.stringify(value, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/**
 * PUT /api/plan/:planId/page: how the plan's page is made and who opens it (lib/pages/plan-access.ts).
 *
 * { blocks, before } whoever may edit the plan: the page's blocks (null: the usual layout again).
 *   `before`: the blocks it had when the editor was opened; 409 when someone changed them since.
 * { claim } someone signed in, for a plan nobody has: it was started in their browser before they had an
 *   account (plan-passes.ts), and becomes theirs.
 *
 * Its own people alone:
 * { locked } whether only its maker edits it (a pipeline's plan always is its people's).
 * { on } whether its link opens for anyone else.
 * { password } what everyone else has to type first; "" takes it off. Only a hash of it is kept.
 * { name } where the page is: /plan/<name>. The names it had go on leading to it. A refusal answers `problem`:
 *   name (not one) or taken.
 *
 * Its own people and the site's owner:
 * { stage } whom it is for: "new", "client", or null: by what was bought from it and what its pipeline posted.
 * { hide } ids of the offers of its layout that it leaves out (plan-stage.ts).
 * { sums } what its calculator starts from in place of the usual (estimate.ts PlanSums); null: the usual again.
 *
 * Its owner alone:
 * { approvers } who may approve what is on it or ask for changes: "link", "pipeline" or "owner" (plan-items.ts).
 *
 * The site's owner alone:
 * { paid } the id of the product they paid for outside this site, which then counts as bought here; null: none.
 */
export async function PUT(request: AppRequest, { params }: { params: Promise<{ planId: string }> }) {
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object") return Response.json({ error: "Invalid JSON" }, { status: 400 });
	if (guestCheckoutRateLimited(`plan-page:${clientIp(request.headers) ?? "unknown"}`, Date.now(), 60)) {
		return Response.json({ error: "Too many changes. Wait a few minutes." }, { status: 429 });
	}
	const open = await openPlan(request, (await params).planId, "edit");
	if (open instanceof Response) return open;
	if ([body.locked, body.on, body.password, body.name].some((v) => v !== undefined) && !open.mine) return Response.json({ error: NOT_YOURS }, { status: 403 });

	const approvers = APPROVERS.find((a) => a === body.approvers);
	if (body.approvers !== undefined && !open.owner) return Response.json({ error: NOT_YOURS }, { status: 403 });
	if (body.approvers !== undefined && !approvers) return Response.json({ error: `approvers is one of: ${APPROVERS.join(", ")}.` }, { status: 400 });

	const change: PlanPageChange = approvers ? { approvers } : {};
	if (body.claim !== undefined) {
		if (!open.viewer || open.page.createdBy || !claims(body.claim, open.page.id)) return Response.json({ error: NOT_YOURS }, { status: 403 });
		change.createdBy = open.viewer;
	}
	if (body.blocks !== undefined) {
		if (!open.viewer && (await promotionVisitorRules()).build === false) return Response.json({ error: "Sign in to change this page." }, { status: 401 });
		if (sorted(body.before ?? null) !== sorted(open.page.blocks)) return Response.json({ error: "Someone changed this page.", conflict: true }, { status: 409 });
		try {
			const blocks = body.blocks === null ? [] : sanitizePageBlocks(PROMOTION_KIND, body.blocks);
			change.blocks = blocks.length ? blocks : null;
		} catch (e) {
			if (e instanceof PageInputError) return Response.json({ error: e.message }, { status: 400 });
			throw e;
		}
	}
	if (typeof body.locked === "boolean" && !open.page.pipelineId) change.locked = body.locked;
	if (typeof body.on === "boolean") change.on = body.on;
	if (typeof body.password === "string") {
		const typed = body.password.trim();
		if (typed.length > PASSWORD_MAX) return Response.json({ error: `A password is at most ${PASSWORD_MAX} characters.` }, { status: 400 });
		change.password = typed ? hashPassword(typed) : null;
	}
	if (body.stage !== undefined || body.hide !== undefined || body.paid !== undefined || body.sums !== undefined) {
		const admin = open.viewer !== null && (await isSiteOwner(open.db, open.viewer));
		if (!admin && (body.paid !== undefined || !open.mine)) return Response.json({ error: NOT_YOURS }, { status: 403 });
		const { stage, hide } = planTerms(body);
		if (body.stage && !stage) return Response.json({ error: `stage is null or one of: ${PLAN_STAGES.join(", ")}.` }, { status: 400 });
		if (body.stage !== undefined) change.stage = stage;
		if (body.hide !== undefined) change.hide = hide;
		if (body.sums !== undefined) change.sums = planSums(body.sums);
		if (body.paid !== undefined) {
			const product = productId(body.paid);
			if (body.paid !== null && !(product && (await planPackages(open.db, [product])).length)) return Response.json({ error: "paid is null or a product's id." }, { status: 400 });
			change.paid = product ? { product, at: new Date().toISOString() } : null;
		}
	}
	try {
		const name = body.name === undefined ? undefined : await renamePlanPage(open.db, open.page.id, body.name);
		await updatePlanPage(open.db, name ?? open.id, change);
		const { password, createdBy: _, ...said } = change;
		return Response.json({ ...said, ...(password === undefined ? {} : { hasPassword: password !== null }), ...(name === undefined ? {} : { name }) });
	} catch (e) {
		if (e instanceof PlanLinkError) return Response.json({ error: e.message, problem: e.problem }, { status: e.status });
		throw e;
	}
}
