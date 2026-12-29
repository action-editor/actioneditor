import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import type { SharedPlan } from "@/lib/business/client-plan";
import { SAMPLE_PLAN } from "@/lib/business/client-plan-sample";
import { mayPlanForClients, planPackages, sharedPlan } from "@/lib/business/client-plan-store";
import { type ClientPlanLayout, clientPlanLayout } from "@/lib/pages/site";
import { CLIENT_PLAN_SAMPLE_TOKEN } from "@/lib/pages/site-paths";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * A client's plan at /plan/<token>, laid out as the owner's own page, for whoever was given its
 * link while that is on; whoever made it sees it before that. The sample's token shows the site's
 * owner a made-up plan. Null for everyone and everything else.
 */
export async function clientPlanPage(token: string): Promise<{ plan: SharedPlan; layout: ClientPlanLayout } | null> {
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const db = getServiceSupabase();
	if (token === CLIENT_PLAN_SAMPLE_TOKEN) {
		if (!viewer || !(await mayPlanForClients(db, viewer))) return null;
		return { plan: { ...SAMPLE_PLAN, packages: await planPackages(db) }, layout: await clientPlanLayout(viewer) };
	}
	const plan = await sharedPlan(db, token, viewer);
	return plan ? { plan, layout: await clientPlanLayout(viewer) } : null;
}
