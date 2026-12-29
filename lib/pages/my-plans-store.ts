/** Reads a person's plan pages and keeps which of them their email updates are about (my-plans.ts). Server only. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { listSharedPipelines, roleSatisfies } from "@/lib/pipeline/access";
import { EMAILED_MAX, emailedOf, type MyPlans } from "./my-plans";
import { listPlans } from "./plan-store";

export async function myPlans(db: SupabaseClient, userId: string): Promise<MyPlans> {
	const [own, shared, { data: user }] = await Promise.all([
		db.from("pipeline_configs").select("id, name").eq("user_id", userId).order("sort_order", { ascending: true }),
		listSharedPipelines(db, userId),
		db.from("users").select("email_plans, email_opt_in").eq("id", userId).maybeSingle<{ email_plans: string[] | null; email_opt_in: boolean | null }>(),
	]);
	const edited = shared.filter((s) => roleSatisfies(s.role, "editor")).map((s) => s.id);
	const others = edited.length ? await db.from("pipeline_configs").select("id, name").in("id", edited) : { data: [], error: null };
	const error = own.error ?? others.error;
	if (error) throw new Error(error.message);
	const pipelines = ([...(own.data ?? []), ...(others.data ?? [])] as { id: string; name: string | null }[]).map((p) => ({ id: p.id, name: p.name ?? "" }));
	const name = new Map(pipelines.map((p) => [p.id, p.name]));
	const plans = (await listPlans(db, userId, [...name.keys()])).map((p) => ({ ...p, pipeline: (p.pipelineId && name.get(p.pipelineId)) || "" }));
	const taken = new Set(plans.map((p) => p.pipelineId));
	return { plans, pipelines: pipelines.filter((p) => !taken.has(p.id)), emailed: emailedOf(user?.email_plans ?? [], plans), newsletter: user?.email_opt_in === true };
}

/** Keeps which of their plans the emails are about, first to last; anything that is not a plan of theirs is left out. */
export async function chooseEmailed(db: SupabaseClient, userId: string, asked: unknown): Promise<MyPlans> {
	const mine = await myPlans(db, userId);
	const chosen = [...new Set(Array.isArray(asked) ? asked : [])].filter((id): id is string => mine.plans.some((p) => p.pageId === id)).slice(0, EMAILED_MAX);
	const { error } = await db.from("users").update({ email_plans: chosen }).eq("id", userId);
	if (error) throw new Error(error.message);
	return { ...mine, emailed: emailedOf(chosen, mine.plans) };
}
