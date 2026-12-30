/**
 * A pipeline and the plan page that is its own (/plan/<name>, plan-access.ts): made in the pipeline's Plan
 * link box, or a plan that was there already, connected from either side. Free for whoever may edit the
 * pipeline, which each function here asks. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { pageSteerId } from "@/lib/business/client-plan";
import { ideasOnPage, isResearched, startFromProfiles } from "@/lib/business/client-plan-store";
import { assertPipelineAccess } from "@/lib/pipeline/access";
import { pipelineAccountIds, type PublishSettings } from "@/lib/posting/pipeline-settings";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { planLinks, saidOnPlan } from "./plan-answers";
import type { PipelinePlan, PlanLinkProblem, Said } from "./plan-items";
import { claims } from "./plan-passes";
import { createPromotionPlan, listPlans, type PlanPage, planOfPipeline, promotionPage, renamePlan, updatePlanPage } from "./plan-store";
import { CLIENT_PLAN_SAMPLE_TOKEN } from "./site-paths";

export class PlanLinkError extends Error {
	readonly status: number;
	constructor(readonly problem: PlanLinkProblem) {
		super(WHY[problem]);
		this.status = problem === "name" ? 400 : 409;
	}
}
const WHY: Record<PlanLinkProblem, string> = {
	name: "A plan's name is 3 to 64 lowercase letters, numbers and dashes.",
	taken: "There is a plan with that name already. Pick another name.",
	elsewhere: "That plan belongs to another pipeline. Disconnect it there first.",
	pipeline: "This pipeline has a plan page already.",
};

const lastSaid = ({ answer, comments }: Said): string => [answer?.at ?? "", comments.at(-1)?.at ?? ""].sort()[1];

/** The plan page of a pipeline, and what people wrote there, for someone who may see the pipeline. */
export async function pipelinePlan(db: SupabaseClient, viewer: string, pipelineId: string): Promise<PipelinePlan> {
	const { role } = await assertPipelineAccess(db, pipelineId, viewer);
	const name = await planOfPipeline(db, pipelineId);
	const found = name && (await promotionPage(db, name));
	if (!found) return { plan: null, ideas: [], said: [], links: [], free: (await listPlans(db, viewer, [])).map(({ id, title }) => ({ id, title })) };
	const { plan, page } = found;
	const [said, links, ideas] = await Promise.all([saidOnPlan(db, page.id), planLinks(db, page.id, viewer), ideasOnPage(db, page.id)]);
	return {
		plan: { name, title: plan.title, on: page.on, hasPassword: page.password !== null, approvers: page.approvers, owner: role === "owner", steerId: pageSteerId(page.id) },
		ideas,
		said: [...said]
			.map(([key, s]) => ({ key, ...s }))
			.filter((s) => s.answer || s.comments.length)
			.sort((a, b) => (lastSaid(a) < lastSaid(b) ? 1 : -1)),
		links,
		free: [],
	};
}

const nameOf = (typed: unknown): string => {
	const parsed = parsePlanId(typed);
	if (!parsed.ok || parsed.id === CLIENT_PLAN_SAMPLE_TOKEN) throw new PlanLinkError("name");
	return parsed.id;
};

/** Gives a plan's page another name, for its own people; links with the one it had go on leading to it. Answers the name. */
export async function renamePlanPage(db: SupabaseClient, pageId: string, typed: unknown): Promise<string> {
	const name = nameOf(typed);
	if (!(await renamePlan(db, pageId, name))) throw new PlanLinkError("taken");
	return name;
}

/** Whether a plan is this person's to put on a pipeline: they made it, or started it in this browser before they had an account. */
const isTheirs = (page: PlanPage, viewer: string, claim: unknown): boolean => (page.createdBy ? page.createdBy === viewer : claims(claim, page.id));

async function connect(db: SupabaseClient, name: string, page: PlanPage, viewer: string, claim: unknown, pipelineId: string): Promise<void> {
	if (page.pipelineId === pipelineId) return;
	if (!isTheirs(page, viewer, claim)) throw new PlanLinkError("taken");
	if (page.pipelineId) throw new PlanLinkError("elsewhere");
	// The pipeline's people change it now, and only its maker once it has no pipeline.
	if (!(await updatePlanPage(db, name, { pipelineId, locked: true, createdBy: viewer }))) throw new PlanLinkError("pipeline");
}

/** Gives a pipeline its plan page: a new one, or a plan of this person's that has that name. `claim`: see plan-passes.ts. */
export async function connectPlan(db: SupabaseClient, viewer: string, pipelineId: string, asked: { plan: unknown; title?: string; claim?: unknown }): Promise<void> {
	const name = nameOf(asked.plan);
	await assertPipelineAccess(db, pipelineId, viewer, "editor");
	const { data } = await db.from("pipeline_configs").select("user_id, name, generation_settings").eq("id", pipelineId).maybeSingle<{ user_id: string; name: string | null; generation_settings: PublishSettings | null }>();
	const page = (await promotionPage(db, name))?.page;
	if (page) await connect(db, name, page, viewer, asked.claim, pipelineId);
	const pageId = page?.id ?? (await createPromotionPlan(db, name, { title: (asked.title?.trim() || data?.name || "").slice(0, 200) }, viewer, pipelineId));
	if (!pageId) throw new PlanLinkError((await planOfPipeline(db, pipelineId)) ? "pipeline" : "taken");
	const ids = pipelineAccountIds(data?.generation_settings ?? {});
	if (!data || ids.length === 0) return;
	const { data: accounts } = await db.from("user_social_connections").select("profile_url").eq("user_id", data.user_id).in("id", ids);
	await startFromProfiles(db, pageId, (accounts ?? []).flatMap((a) => (typeof a.profile_url === "string" ? [a.profile_url] : [])));
}

/** Makes a pipeline for a plan of this person's, steered by the plan's research when it has some. Answers the pipeline's id. */
export async function pipelineFromPlan(db: SupabaseClient, viewer: string, asked: { plan: unknown; claim?: unknown }): Promise<string> {
	const name = nameOf(asked.plan);
	const found = await promotionPage(db, name);
	if (!found || !isTheirs(found.page, viewer, asked.claim)) throw new PlanLinkError("taken");
	if (found.page.pipelineId) throw new PlanLinkError("elsewhere");
	const [{ data: last }, researched] = await Promise.all([db.from("pipeline_configs").select("sort_order").eq("user_id", viewer).order("sort_order", { ascending: false }).limit(1), isResearched(db, found.page.id)]);
	const { data: made, error } = await db
		.from("pipeline_configs")
		.insert({
			user_id: viewer,
			name: found.plan.title.trim() || name,
			generation_settings: researched ? { agent: { steerList: { where: "account", listId: pageSteerId(found.page.id) } } } : {},
			sort_order: ((last?.[0]?.sort_order as number | undefined) ?? -1) + 1,
		})
		.select("id")
		.single<{ id: string }>();
	if (error) throw new Error(error.message);
	try {
		await connect(db, name, found.page, viewer, asked.claim, made.id);
	} catch (err) {
		await db.from("pipeline_configs").delete().eq("id", made.id);
		throw err;
	}
	return made.id;
}

/** Parts a pipeline from its plan page, which stays its maker's with all that is on it. */
export async function disconnectPlan(db: SupabaseClient, viewer: string, pipelineId: string): Promise<void> {
	await assertPipelineAccess(db, pipelineId, viewer, "editor");
	const name = await planOfPipeline(db, pipelineId);
	const page = name && (await promotionPage(db, name))?.page;
	if (page) await updatePlanPage(db, name, { pipelineId: null, locked: true, createdBy: page.createdBy ?? viewer });
}
