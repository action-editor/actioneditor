import { type AppRequest, AppResponse } from "@/src/web/http";
import { planAccess } from "@/lib/pages/plan-access";
import { PASS_SECONDS, passCookie, passwordOpens, signPass } from "@/lib/pages/plan-passes";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { getServiceSupabase } from "@/lib/supabase/service";
import { clientIp } from "@/lib/util/client-ip";

/** Tries at one plan's password from one address, in ten minutes. */
const TRIES = 10;

/** POST /api/plan/:planId/unlock { password }: the right one opens the plan in this browser for thirty days, or until it changes. */
export async function POST(request: AppRequest, { params }: { params: Promise<{ planId: string }> }) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	const typed = ((await request.json().catch(() => null)) as { password?: unknown } | null)?.password;
	if (guestCheckoutRateLimited(`plan-password:${parsed.id}:${clientIp(request.headers) ?? "unknown"}`, Date.now(), TRIES)) {
		return Response.json({ error: "Too many tries. Wait a few minutes." }, { status: 429 });
	}
	const page = (await planAccess(getServiceSupabase(), parsed.id, null))?.page;
	if (!page) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (page.password === null) return Response.json({ ok: true });
	if (typeof typed !== "string" || !passwordOpens(typed.trim(), page.password)) return Response.json({ error: "That is not the password." }, { status: 403 });
	const res = AppResponse.json({ ok: true });
	// Sent back inside another site's frame too, where plans are also shown; plain http is a computer's own copy.
	const framed = request.nextUrl.protocol === "https:" ? ({ secure: true, sameSite: "none", partitioned: true } as const) : ({ sameSite: "lax" } as const);
	res.cookies.set(passCookie(parsed.id), signPass({ id: page.id, password: page.password }), { httpOnly: true, path: "/", maxAge: PASS_SECONDS, ...framed });
	return res;
}
