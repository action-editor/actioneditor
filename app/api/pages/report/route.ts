import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { reportMemberPage, reportPlan } from "@/lib/pages/member";
import { appOrigin } from "@/lib/site/app-origin";
import { PageInputError } from "@/lib/pages/types";
import { guestCheckoutCaller, guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";

/**
 * POST { plan, reason }: a plan at /plan/<name>, emailed to the site's owner.
 * POST { handle, reason } — "Report this page" on a member's page
 * (/u/<handle>): recorded for the site's owner (/admin → Pages). Anyone may
 * report, signed in or not; five reports per address in ten minutes.
 */
export async function POST(request: AppRequest) {
	if (guestCheckoutRateLimited(`page-report:${guestCheckoutCaller(request.headers)}`, Date.now(), 5)) {
		return Response.json({ error: "Too many reports. Wait a few minutes." }, { status: 429 });
	}
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || (typeof body.handle !== "string" && typeof body.plan !== "string")) return Response.json({ error: "Send the page's name." }, { status: 400 });
	const session = await getSessionUserForRequest(request);
	const origin = appOrigin({ request, forOthers: true });
	try {
		if (typeof body.plan === "string") await reportPlan(body.plan, body.reason, origin);
		else await reportMemberPage(String(body.handle), body.reason, session.ok ? session.internalUserId : null, origin);
		return Response.json({ ok: true });
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		return Response.json({ error: message }, { status: e instanceof PageInputError ? 400 : 500 });
	}
}
