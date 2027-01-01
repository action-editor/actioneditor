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
import { isOwners, planAccess } from "@/lib/pages/plan-access";
import { planLinks } from "@/lib/pages/plan-answers";
import { ALL_PARTS, type Approvers, type PlanLink, type PlanPipeline, pipelineParts, withPipelineBlocks } from "@/lib/pages/plan-items";
import { planPipeline } from "@/lib/pages/plan-pipeline";
import { heldNames, planDeal } from "@/lib/pages/plan-deal";
import type { PlanSums } from "@/lib/pages/estimate";
import type { PlanDeal, PlanStage } from "@/lib/pages/plan-stage";
import { promotionPageId } from "@/lib/pages/plan-store";
import { planVisitorRules } from "@/lib/pages/sections";
import { type ClientPlanLayout, clientPlanLayout } from "@/lib/pages/site";
import { sampleStage } from "@/lib/pages/site-paths";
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
	/** Whom it is for, which says how it is laid out. */
	stage: PlanStage;
	/** What the site's owner sells and they do not have yet, on a plan of the owner's. */
	packages: PlanPackage[];
	/** Ids of the offers this plan leaves out. */
	hide: string[];
	/** What its calculator starts from in place of the usual. */
	sums: PlanSums | null;
	/** What was bought and what can be set of it, for its own people and the site's owner. */
	deal: PlanDeal | null;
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

/** `held`: the names of what is had on it. */
export type PlanInIndex = MyPlan & { held: string[] };

/** What /plan shows whoever opens it: what starting a plan comes with, and the plans they have. */
export async function planIndex(): Promise<{ offer: StartOffer; plans: PlanInIndex[] }> {
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const db = getServiceSupabase();
	const [offer, mine] = await Promise.all([startOffer(), viewer && myPlans(db, viewer)]);
	const plans = mine ? mine.plans : [];
	// Only its own people are told what was bought.
	const held = await heldNames(db, plans.filter((p) => p.edit));
	return { offer, plans: plans.map((p) => ({ ...p, held: held.get(p.pageId) ?? [] })) };
}

/** A sample's address shows the site's owner a made-up plan in that layout of theirs. */
export async function samplePlanPage(name: string): Promise<{ plan: PlanResearch; stage: PlanStage; packages: PlanPackage[]; layout: ClientPlanLayout } | null> {
	const stage = sampleStage(name);
	if (!stage) return null;
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const db = getServiceSupabase();
	if (!viewer || !(await isSiteOwner(db, viewer))) return null;
	return { plan: SAMPLE_PLAN, stage, packages: await planPackages(db), layout: await clientPlanLayout(viewer, stage) };
}

export type PlanFound = { detail: PromotionPlanDetail; page: PlanPageData };

/** A plan at /plan/<name>, by a name it had before too: `detail.plan.id` is the one it has. "off": its link opens for its own people only; "password": it asks for one first; null: there is none, and anyone may start it. */
export async function planPage(name: string): Promise<PlanFound | "off" | "password" | null> {
	const db = getServiceSupabase();
	const viewer = await readFirstPartyInternalUserId().catch(() => null);
	const access = await planAccess(db, name, viewer, await cookies());
	if (!access) return (await promotionPageId(db, name)) ? "off" : null;
	if (access.asks) return "password";
	const { page, edit, mine, owner, approve } = access;
	const dealt = Promise.all([isOwners(db, page), viewer !== null && isSiteOwner(db, viewer)]).then(async ([owners, admin]) => ({ owners, admin, ...(await planDeal(db, page, { sells: owners, admin })) }));
	const [detail, rules, { owners, admin, stage, offers, deal }, layout] = await Promise.all([
		getPlanWithDetails(db, name),
		promotionVisitorRules(access.plan.visitors),
		dealt,
		page.client ? dealt.then((d) => clientPlanLayout(viewer, d.stage)) : null,
	]);
	if (!detail) return null;
	const client = layout && { ...layout, blocks: owners ? layout.blocks : null, draft: owners && layout.draft };
	const parts = edit ? ALL_PARTS : pipelineParts(page.blocks ?? (client?.blocks ? withPipelineBlocks(client.blocks, usualPipelineBlocks()) : null));
	const [shown, pipeline, links, weeks] = await Promise.all([
		shownResearch(db, page.id, detail.plan.title.trim() || name),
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
			stage,
			packages: offers,
			hide: page.terms.hide,
			sums: page.sums,
			deal: mine || admin ? deal : null,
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
