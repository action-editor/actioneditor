import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { sendPrepaidReminders } from "@/lib/payments/prepaid-reminder";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * Scheduled job, hourly: email the buyer of a prepaid month 7 days before it
 * ends, 3 days before and on its last day, unless they paid again
 * (lib/payments/prepaid-reminder.ts). Each reminder goes out once per period,
 * so the run can repeat freely. Secured by CRON_SECRET.
 */

export const maxDuration = 300;

const BUDGET_MS = 240_000;

export async function GET(request: AppRequest) {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const refused = cronRefusal(request);
	if (refused) return refused;

	try {
		const run = await sendPrepaidReminders(getServiceSupabase(), { budgetMs: BUDGET_MS });
		return Response.json({ ok: true, ...run });
	} catch (err) {
		console.error("[prepaid-reminders] failed", err);
		return Response.json({ error: "Reminder run failed" }, { status: 500 });
	}
}
