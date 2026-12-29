import type { AppRequest } from "@/src/web/http";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { commentAuthor, NOT_YOURS, openPlan } from "@/lib/pages/plan-access";
import { addPlanLink, readLink, removePlanLink } from "@/lib/pages/plan-answers";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { clientIp } from "@/lib/util/client-ip";

type Context = { params: Promise<{ planId: string }> };

async function body(request: AppRequest): Promise<Record<string, unknown>> {
	return ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
}

const busy = (request: AppRequest): boolean => guestCheckoutRateLimited(`plan-link:${clientIp(request.headers) ?? "unknown"}`, Date.now(), 60);

/**
 * The addresses people leave on a plan: footage, a shared folder, a page to look at. Nothing fetches them.
 *
 * POST { url, note?, name? } → PlanLink, by anyone who may see the plan, unless what visitors add is off
 * DELETE { id } → 204, by whoever may edit the plan, or the account that added it
 */
export async function POST(request: AppRequest, { params }: Context) {
	if (busy(request)) return Response.json({ error: "Too many changes. Wait a few minutes." }, { status: 429 });
	const open = await openPlan(request, (await params).planId);
	if (open instanceof Response) return open;
	const sent = await body(request);
	const url = readLink(sent.url);
	if (!url) return Response.json({ error: "Enter a web address." }, { status: 400 });
	if (!open.edit && ((await promotionVisitorRules()).contentRows === false || open.plan.visitors.contentRows === false)) return Response.json({ error: "Adding to this plan is off." }, { status: 403 });
	const note = typeof sent.note === "string" ? sent.note.trim().slice(0, 300) : "";
	const link = await addPlanLink(open.db, { pageId: open.page.id, name: open.id }, { url, note }, { userId: open.viewer, name: await commentAuthor(open, sent.name) });
	return link ? Response.json(link, { status: 201 }) : Response.json({ error: "This plan has as many links as it can hold." }, { status: 409 });
}

export async function DELETE(request: AppRequest, { params }: Context) {
	const open = await openPlan(request, (await params).planId);
	if (open instanceof Response) return open;
	const { id } = await body(request);
	if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "Which link?" }, { status: 400 });
	if (!open.edit && !open.viewer) return Response.json({ error: NOT_YOURS }, { status: 403 });
	const gone = await removePlanLink(open.db, open.page.id, id, open.edit ? null : open.viewer);
	return gone ? new Response(null, { status: 204 }) : Response.json({ error: "That link is not here." }, { status: 404 });
}
