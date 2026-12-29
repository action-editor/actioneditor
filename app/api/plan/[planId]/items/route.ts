import type { AppRequest } from "@/src/web/http";
import { commentAuthor, NOT_AN_APPROVER, openPlan } from "@/lib/pages/plan-access";
import { ANSWERS, type Answer } from "@/lib/pages/plan-items";
import { COMMENT_MAX, sayOfItem } from "@/lib/pages/plan-answers";
import { planItemTitle } from "@/lib/pages/plan-pipeline";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { clientIp } from "@/lib/util/client-ip";

/**
 * POST /api/plan/:planId/items { key, status?, comment?, name? } → Said
 *
 * What someone with the plan's link says of a video or clip idea of its pipeline (`key`,
 * lib/pages/plan-items.ts): "approved", "rejected" or "" to take the answer back, a comment, or both.
 * An answer is for those its owner lets approve (plan-access.ts).
 * The pipeline's people see it with the video; nothing is posted, scheduled or deleted by it.
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ planId: string }> }) {
	if (guestCheckoutRateLimited(`plan-item:${clientIp(request.headers) ?? "unknown"}`, Date.now(), 60)) {
		return Response.json({ error: "Too many changes. Wait a few minutes." }, { status: 429 });
	}
	const open = await openPlan(request, (await params).planId);
	if (open instanceof Response) return open;
	const { db, page, plan, edit, approve, viewer } = open;
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const key = typeof body.key === "string" ? body.key : "";
	const status = body.status === "" ? "" : ANSWERS.find((a) => a === body.status);
	const comment = typeof body.comment === "string" ? body.comment.trim().slice(0, COMMENT_MAX) : "";
	if (status === undefined && !comment) return Response.json({ error: "Say approved, rejected or write a comment." }, { status: 400 });
	if (status !== undefined && !approve) return Response.json({ error: NOT_AN_APPROVER }, { status: 403 });
	if (comment && !edit) {
		const rules = await promotionVisitorRules();
		if (rules.comments === false || plan.visitors.comments === false) return Response.json({ error: "Comments are off on this plan." }, { status: 403 });
	}
	const title = page.pipelineId ? await planItemTitle(db, page.pipelineId, key) : null;
	if (title === null) return Response.json({ error: "This is no longer here." }, { status: 404 });
	const author = { userId: viewer, name: await commentAuthor(open, body.name) };
	return Response.json(await sayOfItem(db, { pageId: page.id, name: open.id }, { key, title }, { ...(status === undefined ? {} : { status: status as Answer | "" }), ...(comment ? { comment } : {}) }, author));
}
