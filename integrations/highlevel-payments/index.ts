/**
 * HighLevel payments' public surface: its payment method (lib/payments/methods.ts
 * reaches it through here) and the setup page's test. Its routes are mounted
 * from app/api/highlevel-payments/ and app/api/cron/highlevel-payments-sweep/;
 * its browser button is ./client.tsx.
 */
import { checkHighLevelPaymentsSetup } from "./api";
import { highLevelPaymentsConfig } from "./config";

export { HIGHLEVEL_PAYMENTS } from "./config";
export { highLevelPaymentMethod } from "./method";
export { runHighLevelPaymentsSweep, sweepHighLevelPaymentsNow } from "./routes/sweep";

/** The setup page's Test button. */
export function checkHighLevelPayments(): Promise<{ ok: boolean; detail: string }> {
	return checkHighLevelPaymentsSetup(highLevelPaymentsConfig());
}
