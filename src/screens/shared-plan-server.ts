import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import type { PlanPackage, PlanResearch } from "@/lib/business/client-plan";
import { SAMPLE_PLAN } from "@/lib/business/client-plan-sample";
import { claudeFor, isSiteOwner, planPackages, shownResearch } from "@/lib/business/client-plan-store";
import type { PlanWeek } from "@/lib/business/plan-week";
import { planWeeks } from "@/lib/business/plan-week-store";
import type { Goal } from "@/lib/onboarding/goals";
import { usualPipelineBlocks } from "@/lib/pages/client-plan-seed";
import { promotionPageView, promotionVisitorRules } from "@/lib/pages/entries";
import type { MyPlan } from "@/lib/pages/my-plans";
import { myPlans } from "@/lib/pages/my-plans-store";
import { planAccess } from "@/lib/pages/plan-access";
import { planLinks } from "@/lib/pages/plan-answers";
import { ALL_PARTS, type Approvers, type PlanLink, type PlanPipeline, pipelineParts, withPipelineBlocks } from "@/lib/pages/plan-items";
import { passCookie } from "@/lib/pages/plan-passes";
import { planPipeline } from "@/lib/pages/plan-pipeline";
import { type PlanPage, promotionPageId } from "@/lib/pages/plan-store";
import { planVisitorRules } from "@/lib/pages/sections";
import { type ClientPlanLayout, clientPlanLayout } from "@/lib/pages/site";
import { CLIENT_PLAN_SAMPLE_TOKEN } from "@/lib/pages/site-paths";
import type { PageBlock } from "@/lib/pages/types";
import { getPlanWithDetails, type PromotionPlanDetail } from "@/lib/social/promotion-plan";
import { getServiceSupabase } from "@/lib/supabase/service";
import { cookies } from "@/src/web/request";

/** What a plan's page is drawn with beside the plan itself, as this visitor may see it. */
export interface PlanPageData {
	edit: boolean;
	/** The viewer's own (lib/pages/plan-access.ts). */
	mine: boolean;
	/** Only its maker edits it. */
	locked: boolean;
	/** Its link opens for others than its own people. */
	on: boolean;
	hasPassword: boolean;
	approvers: Approvers;
	/** The viewer says who may approve. */
	owner: boolean;
	/** The viewer may approve what is on it, or ask for changes. */
	approve: boolean;
	hasPipeline: boolean;
	/** Nobody has it: it was started without an account (lib/pages/plan-passes.ts). */
	unclaimed: boolean;
	signedIn: boolean;
	/** The viewer may lay it out with blocks. */
	build: boolean;
	/** The viewer may leave links. */
	adding: boolean;
	blocks: PageBlock[] | null;
	goals: Goal[];
	/** The research its blocks show. */
	research: PlanResearch | null;
	/** What the site's owner sells, on a plan of theirs. */
	packages: PlanPackage[];
	pipeline: PlanPipeline | null;
	links: PlanLink[];
	/** The numbers of its accounts, the newest week first. */
	weeks: PlanWeek[];
	/** On a pipeline's plan: the site's header and footer around it, and on the site owner's own the layout they saved for clients. */
	client: ClientPlanLayout | null;
	/** Someone else's words on the owner's site: whoever reads it may report it to them. */
	report: boolean;
}

/** What someone who opened an address without a plan is offered with starting one. */
export interface StartOffer {
	signedIn: boolean;
	/** The site researches this one for nothing: for everybody's first, once they signed up and joined its newsletter. */
	free: boolean;
}

export async function startOffer(): Promise<StartOffer> {
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	// A plan can be started without it.
	const { claude, free } = await claudeFor(getServiceSupabase(), viewer).catch((err: unknown) => {
		console.warn("[plans] no offer:", err instanceof Error ? err.message : err);
		return { claude: null, free: null };
	});
	return { signedIn: viewer !== null, free: claude === "free" || free === "account" || free === "newsletter" };
}

/** What /plan shows whoever opens it: what starting a plan comes with, and the plans they have. */
export async function planIndex(): Promise<{ offer: StartOffer; plans: MyPlan[] }> {
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const [offer, mine] = await Promise.all([startOffer(), viewer && myPlans(getServiceSupabase(), viewer)]);
	return { offer, plans: mine ? mine.plans : [] };
}

/** The sample's address shows the site's owner a made-up plan in their layout. */
export async function samplePlanPage(name: string): Promise<{ plan: PlanResearch; packages: PlanPackage[]; layout: ClientPlanLayout } | null> {
	if (name !== CLIENT_PLAN_SAMPLE_TOKEN) return null;
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const db = getServiceSupabase();
	if (!viewer || !(await isSiteOwner(db, viewer))) return null;
	return { plan: SAMPLE_PLAN, packages: await planPackages(db), layout: await clientPlanLayout(viewer) };
}

/** Whether a plan is one of the site owner's: their pipeline's, or one they made. */
async function isOwners(db: ReturnType<typeof getServiceSupabase>, page: PlanPage): Promise<boolean> {
	const owner = page.pipelineId ? (await db.from("pipeline_configs").select("user_id").eq("id", page.pipelineId).maybeSingle<{ user_id: string }>()).data?.user_id : page.createdBy;
	return owner ? isSiteOwner(db, owner) : false;
}

export type PlanFound = { detail: PromotionPlanDetail; page: PlanPageData };

/** A plan at /plan/<name>. "off": its link opens for its own people only; "password": it asks for one first; null: there is none, and anyone may start it. */
export async function planPage(name: string): Promise<PlanFound | "off" | "password" | null> {
	const db = getServiceSupabase();
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const access = await planAccess(db, name, viewer, (await cookies()).get(passCookie(name))?.value);
	if (!access) return (await promotionPageId(db, name)) ? "off" : null;
	if (access.asks) return "password";
	const { page, edit, mine, owner, approve } = access;
	const [detail, owners, rules, layout] = await Promise.all([getPlanWithDetails(db, name), isOwners(db, page), promotionVisitorRules(access.plan.visitors), page.client ? clientPlanLayout(viewer) : null]);
	if (!detail) return null;
	const client = layout && { ...layout, blocks: owners ? layout.blocks : null, draft: owners && layout.draft };
	const parts = edit ? ALL_PARTS : pipelineParts(page.blocks ?? (client?.blocks ? withPipelineBlocks(client.blocks, usualPipelineBlocks()) : null));
	const [shown, packages, pipeline, links, weeks] = await Promise.all([
		shownResearch(db, page.id, detail.plan.title.trim() || name),
		owners ? planPackages(db) : [],
		planPipeline(db, page, name, parts),
		parts.links ? planLinks(db, page.id, viewer) : [],
		parts.numbers ? planWeeks(db, page.id) : [],
	]);
	return {
		detail,
		page: {
			edit,
			mine,
			locked: page.locked,
			on: page.on,
			hasPassword: page.password !== null,
			approvers: page.approvers,
			owner,
			approve,
			hasPipeline: page.pipelineId !== null,
			unclaimed: page.createdBy === null && page.pipelineId === null,
			signedIn: viewer !== null,
			build: edit && (viewer !== null || rules.build !== false),
			adding: edit || rules.contentRows,
			blocks: page.blocks,
			...shown,
			packages,
			pipeline,
			links,
			weeks,
			client,
			report: !owners && !mine,
		},
	};
}

/** The section order and visitor rules it is drawn with: on a plan only its own people edit, everyone else still comments and answers. */
export async function planView(name: string, edit: boolean) {
	const view = await promotionPageView(name);
	if (edit) return view;
	return { ...view, visitors: { ...(view.visitors ?? planVisitorRules({ comments: true, contentRows: false, blocks: [] }, {})), contentRows: false, blocks: [] }, siteVisitors: undefined };
}
