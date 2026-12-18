import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { processGhlReferralDunning } from "@/lib/ghl/referral-lifecycle";

/**
 * Daily: retry BeeHiiv welcome enrollments and send unpaid / grace /
 * failed-billing reminders for HighLevel affiliate referrals.
 */
export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;

	try {
		const result = await processGhlReferralDunning();
		return Response.json({ ok: true, ...result });
	} catch (err) {
		console.error("[ghl-referral-dunning] failed", err);
		return Response.json({ error: "Dunning run failed" }, { status: 500 });
	}
}
