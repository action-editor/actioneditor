/**
 * The setup page's "Test" button: ask a provider whether the keys it has now
 * are accepted. Server only. Each test reads something harmless and creates
 * nothing; its answer never holds a key.
 */

import { agentCashPaymentMethod } from "@/integrations/agentcash";
import { checkHostedStoreSetup } from "@/integrations/hosted-store";
import { checkHighLevelPayments } from "@/integrations/highlevel-payments";
import { checkPayPalSetup } from "@/integrations/paypal";
import { checkResendSetup } from "@/integrations/resend";
import { checkStripeSetup } from "@/integrations/stripe";
import { checkTurbopufferSetup } from "@/integrations/turbopuffer";

/**
 * `detail` is English, for logs and tools; `code` (with `values`) names the
 * same sentence under setup.checks in lib/i18n/messages, so the page can show
 * it in the reader's language. No code: show `detail` as it is.
 */
export type SetupCheck = { ok: boolean; detail: string; code?: string; values?: Record<string, string | number> };

const CHECKS: Readonly<Record<string, () => Promise<SetupCheck>>> = {
	paypal: checkPayPalSetup,
	stripe: checkStripeSetup,
	"highlevel-payments": checkHighLevelPayments,
	resend: checkResendSetup,
	turbopuffer: () => checkTurbopufferSetup(),
	"hosted-store": () => checkHostedStoreSetup(),
	agentcash: async () =>
		agentCashPaymentMethod.configured(process.env)
			? { ok: true, code: "agentcashSet", detail: "The payee address and Coinbase keys are set. They are checked when a payment is taken." }
			: { ok: false, code: "agentcashMissing", detail: "The payee address or the Coinbase keys are not set." },
};

export function hasSetupCheck(id: string): boolean {
	return id in CHECKS;
}

export async function runSetupCheck(id: string): Promise<SetupCheck> {
	const check = CHECKS[id];
	if (!check) return { ok: false, code: "noTest", detail: "There is no test for this provider." };
	try {
		return await check();
	} catch (err) {
		return err instanceof Error ? { ok: false, detail: err.message } : { ok: false, code: "testFailed", detail: "The test failed." };
	}
}
