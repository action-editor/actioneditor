import type { AppRequest } from "@/src/web/http";
import { buildMoveUpNotice } from "@/lib/access/sale-email";
import { planPackages } from "@/lib/business/client-plan-store";
import { emailOwners } from "@/lib/email/owners";
import { isOwners, openPlan } from "@/lib/pages/plan-access";
import { planDeal } from "@/lib/pages/plan-deal";
import { keepPlanSale } from "@/lib/pages/plan-sales";
import { productId } from "@/lib/pages/plan-stage";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { appOrigin } from "@/lib/site/app-origin";
import { clientIp } from "@/lib/util/client-ip";

/**
 * POST /api/plan/:planId/buy: what a visitor of a plan does about something it offers (lib/pages/plan-deal.ts). 204.
 *
 * { product } someone signed in, who came from the plan, opens this product's payment: what they then buy counts
 *   for the plan. Nothing is charged here.
 * { product, move: true } whoever sees the plan wants this product in place of the smaller one they pay for each
 *   month. Nothing is bought or changed: the site's owner is told, once a day.
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ planId: string }> }) {
	if (guestCheckoutRateLimited(`plan-buy:${clientIp(request.headers) ?? "unknown"}`, Date.now(), 30)) return Response.json({ error: "Too many changes. Wait a few minutes." }, { status: 429 });
	const open = await openPlan(request, (await params).planId);
	if (open instanceof Response) return open;
	const { db, page, viewer } = open;
	const sent = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const product = productId(sent.product);
	const notOffered = () => Response.json({ error: "That is not offered here." }, { status: 400 });

	if (sent.move === true) {
		const wanted = product && (await planDeal(db, page, { sells: await isOwners(db, page) })).offers.find((p) => p.id === product && p.move);
		if (!wanted) return notOffered();
		if (await keepPlanSale(db, { pageId: page.id, productId: product, userId: viewer, wish: true })) {
			const origin = appOrigin({ request, forOthers: true });
			const notice = buildMoveUpNotice({ product: wanted.name, plan: open.plan.title.trim() || open.id, url: origin && `${origin}/plan/${open.id}` });
			// The wish is on the plan too, for its own people, whether or not the email goes out.
			await emailOwners(notice, `move-up:${page.id}:${product}:${new Date().toISOString().slice(0, 10)}`);
		}
		return new Response(null, { status: 204 });
	}
	if (!viewer) return Response.json({ error: "Sign in first." }, { status: 401 });
	if (!product || !(await planPackages(db, [product])).length) return notOffered();
	await keepPlanSale(db, { pageId: page.id, productId: product, userId: viewer, wish: false });
	return new Response(null, { status: 204 });
}
