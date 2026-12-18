import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { runHighLevelPaymentsSweep } from "@/integrations/highlevel-payments";

/** Cron: /api/cron/highlevel-payments-sweep, every 10 minutes. Secured by CRON_SECRET; the sweep is in integrations/highlevel-payments. */

export const maxDuration = 300;

export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;
	return runHighLevelPaymentsSweep();
}
