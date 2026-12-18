import type { AppRequest } from "@/src/web/http";
import { affiliateProducts } from "@/lib/access/checkout-page";
import { NO_STORE } from "@/lib/access/http";
import { AffiliateInputError, earningsFor, setPayoutEmail } from "@/lib/affiliates/store";
import { productReferralLink, referralLink } from "@/lib/affiliates/types";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { learnRemote } from "@/lib/learn/link";
import { isLearnRemote } from "@/lib/learn/types";
import { requestOrigin } from "@/lib/oauth/metadata";

/**
 * Settings → Earnings.
 *
 * GET → { on, percent, holdDays, code, link, products, ownerCode, payoutEmail, totals, referred, referrals }
 * PATCH { payoutEmail } → { payoutEmail }: where the owner pays them (PayPal).
 */
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	try {
		const earnings = await earningsFor(session.internalUserId);
		const origin = requestOrigin(request);
		const link = earnings.code ? referralLink(origin, earnings.code) : null;
		// Each product's checkout page, with this person's code on it.
		const { on, code } = earnings;
		const products = on && code ? (await affiliateProducts()).map((p) => ({ name: p.name, amount: p.amount, link: productReferralLink(origin, p.path, code) })) : [];
		// On actioneditor.com a site owner's code also goes in their own site's /admin → Affiliates (D4).
		const ownerCode = isLearnRemote(origin, learnRemote());
		return Response.json({ ...earnings, link, products, ownerCode }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

export async function PATCH(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const body = (await request.json().catch(() => null)) as { payoutEmail?: unknown } | null;
	if (!body || !("payoutEmail" in body)) return Response.json({ error: "Send payoutEmail." }, { status: 400, headers: NO_STORE });
	try {
		return Response.json({ payoutEmail: await setPayoutEmail(session.internalUserId, body.payoutEmail) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

function errorResponse(e: unknown): Response {
	if (e instanceof AffiliateInputError) return Response.json({ error: e.message }, { status: 400, headers: NO_STORE });
	console.error("[affiliates]", e);
	return Response.json({ error: "Earnings could not be read." }, { status: 500, headers: NO_STORE });
}
