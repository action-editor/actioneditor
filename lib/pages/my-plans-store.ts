/** Reads a person's plan pages and keeps which of them their email updates are about (my-plans.ts). Server only. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { listSharedPipelines, type PipelineRole, roleSatisfies } from "@/lib/pipeline/access";
import { EMAILED_MAX, emailedOf, type MyPlans } from "./my-plans";
import { listPlans } from "./plan-store";

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}
type Pipeline = { id: string; name: string | null };

export async function myPlans(db: SupabaseClient, userId: string): Promise<MyPlans> {
	const [own, shared, { data: user }] = await Promise.all([
		db.from("pipeline_configs").select("id, name").eq("user_id", userId).order("sort_order", { ascending: true }),
		listSharedPipelines(db, userId),
		db.from("users").select("email_plans, email_opt_in").eq("id", userId).maybeSingle<{ email_plans: string[] | null; email_opt_in: boolean | null }>(),
	]);
	const others = shared.length ? rowsOf<Pipeline>(await db.from("pipeline_configs").select("id, name").in("id", shared.map((s) => s.id))) : [];
	const role = new Map<string, PipelineRole>(shared.map((s) => [s.id, s.role]));
	const pipelines = [...rowsOf<Pipeline>(own), ...others].map((p) => ({ id: p.id, name: p.name ?? "", role: role.get(p.id) ?? "owner" }));
	const listed = await listPlans(db, userId, pipelines.map((p) => p.id));
	const weekly = new Set(listed.length ? rowsOf<{ page_id: string }>(await db.from("plan_research").select("page_id").in("page_id", listed.map((p) => p.pageId)).not("weekly_usd", "is", null)).map((r) => r.page_id) : []);
	const plans = listed.map((p) => {
		const pipeline = pipelines.find((x) => x.id === p.pipelineId);
		const mine = pipeline?.role ?? "owner";
		return { ...p, pipeline: pipeline?.name ?? "", edit: roleSatisfies(mine, "editor"), approve: p.approvers !== "owner" || mine === "owner", weekly: weekly.has(p.pageId) };
	});
	const taken = new Set(plans.map((p) => p.pipelineId));
	return { plans, pipelines: pipelines.filter((p) => roleSatisfies(p.role, "editor") && !taken.has(p.id)).map(({ id, name }) => ({ id, name })), emailed: emailedOf(user?.email_plans ?? [], plans), newsletter: user?.email_opt_in === true };
}

/** Keeps which of their plans the emails are about, first to last; anything that is not a plan of theirs is left out. */
export async function chooseEmailed(db: SupabaseClient, userId: string, asked: unknown): Promise<MyPlans> {
	const mine = await myPlans(db, userId);
	const chosen = [...new Set(Array.isArray(asked) ? asked : [])].filter((id): id is string => mine.plans.some((p) => p.pageId === id)).slice(0, EMAILED_MAX);
	const { error } = await db.from("users").update({ email_plans: chosen }).eq("id", userId);
	if (error) throw new Error(error.message);
	return { ...mine, emailed: emailedOf(chosen, mine.plans) };
}
