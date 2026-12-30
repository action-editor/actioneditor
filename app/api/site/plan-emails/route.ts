import { type PlanEmail, planEmail } from "@/lib/business/plan-email";
import { planFields } from "@/lib/business/plan-mail";
import { addDays, dayOf, today, WORKDAYS } from "@/lib/business/plan-week";
import { myPlans } from "@/lib/pages/my-plans-store";
import { getBeehiivPublicationId } from "@/lib/site/account-pages";
import { siteUrl } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { AppRequest } from "@/src/web/http";

/** What /admin → Plan emails shows. */
export interface PlanEmailSetup {
	/** Numbers are read for the emails (the setting `planUpdates`). */
	on: boolean;
	/** The site can reach its newsletter (a key, and which publication), and be reached by it. */
	key: boolean;
	publication: boolean;
	token: boolean;
	/** The webhook's address, without its token. */
	webhook: string;
	email: PlanEmail;
	/** How many plans are in the owner's own email updates, and what the fields hold for them on that weekday. */
	plans: number;
	fields: Record<string, string>;
}

/** GET ?day=<1 to 5, Monday first>, for the site's owner → PlanEmailSetup. The weekday is the last one there was. */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const db = getServiceSupabase();
	const now = today();
	const asked = Number(request.nextUrl.searchParams.get("day"));
	const date = addDays(now.week, (WORKDAYS.includes(asked) ? asked : 1) - 1);
	const mine = await myPlans(db, owner.userId);
	const { planUpdates, design } = siteSettings();
	const setup: PlanEmailSetup = {
		on: planUpdates,
		key: Boolean(process.env.BEEHIIV_API_KEY?.trim()),
		publication: Boolean(getBeehiivPublicationId()),
		token: Boolean(process.env.BEEHIIV_WEBHOOK_TOKEN?.trim()),
		webhook: siteUrl("/api/beehiiv/webhook"),
		email: planEmail(siteName(), design),
		plans: mine.emailed.length,
		fields: Object.fromEntries((await planFields(db, mine, dayOf(date > now.date ? addDays(date, -7) : date))).map((f) => [f.name, f.value])),
	};
	return Response.json(setup, { headers: { "Cache-Control": "no-store" } });
}
