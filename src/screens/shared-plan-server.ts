import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import type { SharedPlan } from "@/lib/business/client-plan";
import { SAMPLE_PLAN } from "@/lib/business/client-plan-sample";
import { isSiteOwner, openClientPage, planPackages, planResearch, sharedPlan } from "@/lib/business/client-plan-store";
import { planVisitorRules } from "@/lib/pages/sections";
import { promotionPageView, promotionVisitorRules } from "@/lib/pages/entries";
import { planAccess } from "@/lib/pages/plan-access";
import { type ClientPlanLayout, clientPlanLayout } from "@/lib/pages/site";
import { CLIENT_PLAN_SAMPLE_TOKEN, isClientPlanToken } from "@/lib/pages/site-paths";
import type { PageBlock } from "@/lib/pages/types";
import { getPlanWithDetails, type PromotionPlanDetail } from "@/lib/social/promotion-plan";
import { getServiceSupabase } from "@/lib/supabase/service";

/** What a plan's page is drawn with beside the plan itself, as this visitor may see it. */
export interface PlanPageData {
	edit: boolean;
	/** The viewer made it. */
	mine: boolean;
	/** Only its maker edits it. */
	locked: boolean;
	signedIn: boolean;
	/** The viewer may lay it out with blocks. */
	build: boolean;
	blocks: PageBlock[] | null;
	/** The research its blocks show. */
	research: SharedPlan | null;
	/** Which client of the viewer's own that is. */
	researchId: string | null;
	/** Behind a client's code: the site owner's layout around it; its blocks only on a plan the owner made. */
	client: ClientPlanLayout | null;
}

/** The sample's code shows the site's owner a made-up plan in their layout. */
export async function samplePlanPage(token: string): Promise<{ plan: SharedPlan; layout: ClientPlanLayout } | null> {
	if (token !== CLIENT_PLAN_SAMPLE_TOKEN) return null;
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const db = getServiceSupabase();
	if (!viewer || !(await isSiteOwner(db, viewer))) return null;
	return { plan: { ...SAMPLE_PLAN, packages: await planPackages(db) }, layout: await clientPlanLayout(viewer) };
}

/** A plan at /plan/<name>, or a client's behind its code; null when there is none for this visitor. */
export async function planPage(id: string): Promise<{ detail: PromotionPlanDetail; page: PlanPageData } | null> {
	const db = getServiceSupabase();
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const client = isClientPlanToken(id) ? await sharedPlan(db, id, viewer) : null;
	if (isClientPlanToken(id) && !client) return null;
	let access = await planAccess(db, id, viewer);
	if (!access && client) {
		// One made before its page held comments and posts.
		await openClientPage(db, id, client.plan.name, client.ownerId);
		access = await planAccess(db, id, viewer);
	}
	const detail = access && (await getPlanWithDetails(db, id));
	if (!access || !detail) return null;
	const { page, edit, mine } = access;
	const [layout, rules, attached] = await Promise.all([client ? clientPlanLayout(viewer) : null, promotionVisitorRules(), page.research ? planResearch(db, page.research) : null]);
	const research = client ?? attached;
	return {
		detail,
		page: {
			edit,
			mine,
			locked: page.locked,
			signedIn: viewer !== null,
			build: edit && (viewer !== null || rules.build !== false),
			blocks: page.blocks,
			research: research?.plan ?? null,
			researchId: viewer !== null && research?.ownerId === viewer ? research.id : null,
			client: layout && { ...layout, blocks: client?.siteOwners ? layout.blocks : null, draft: client?.siteOwners === true && layout.draft },
		},
	};
}

/** The section order and visitor rules it is drawn with: on a plan only its maker edits, everyone else still comments and answers. */
export async function planView(id: string, edit: boolean) {
	const view = await promotionPageView(id);
	if (edit) return view;
	return { ...view, visitors: { ...(view.visitors ?? planVisitorRules({ comments: true, contentRows: false, blocks: [] }, {})), contentRows: false, blocks: [] }, siteVisitors: undefined };
}
