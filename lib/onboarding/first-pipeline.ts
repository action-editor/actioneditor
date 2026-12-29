/**
 * The pipeline a person has from signing up: named after their social account or website, with their
 * accounts and website on it, and a plan page of its own that knows what they answered. Nothing is
 * posted, asked of Claude or paid for here. Made once: asked again, it answers the same one and adds
 * what an earlier try did not get to. Server only.
 */
import { randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { pageSteerId } from "@/lib/business/client-plan";
import { changeResearch } from "@/lib/business/client-plan-store";
import { mainArea } from "@/lib/business/profile";
import { readProfile } from "@/lib/business/store";
import { connectPlan } from "@/lib/pages/pipeline-plan";
import { planName } from "@/lib/pages/plan-browser";
import { planOfPipeline, promotionPageId } from "@/lib/pages/plan-store";
import { accountCard } from "@/lib/posting/account-card";
import { readTypedAccount } from "@/lib/social/typed-accounts";
import { hasIdleOwnerTab } from "@/lib/rss/poll";
import { waitUntil } from "@/lib/util/wait-until";
import { addWebsite } from "@/lib/website/create";
import { refreshWebsiteSource } from "@/lib/website/refresh";
import { goalsIn } from "./goals";

/** In the settings of the pipeline made here. */
const MARK = { fromSignUp: true };
/** Accounts put on it; the rest stay in Social Accounts. */
const ACCOUNTS = 8;
const LETTERS = "abcdefghijkmnpqrstuvwxyz23456789";

export interface FirstPipeline {
	pipelineId: string;
	name: string;
	/** Its plan is at /plan/<plan>. */
	plan: string;
}

interface Account {
	id: string;
	platform: string | null;
	display_name: string | null;
	profile_url: string | null;
}

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

/** Pure: what the pipeline is called: the first account's handle, else its name, else the website's. */
export function firstPipelineName(accounts: readonly Pick<Account, "display_name" | "profile_url">[], website: string): string {
	for (const a of accounts) {
		const read = a.profile_url ? readTypedAccount(a.profile_url) : null;
		const name = (read?.ok ? read.handle : a.display_name)?.trim();
		if (name) return name.slice(0, 80);
	}
	return URL.canParse(website) ? new URL(website).hostname.replace(/^www\./, "") : "";
}

/** The name, and letters nobody guesses: whoever knows the address can open the page. */
const planAddress = (name: string): string => `${planName(name).slice(0, 40).replace(/-+$/, "") || "plan"}-${Array.from({ length: 5 }, () => LETTERS[randomInt(LETTERS.length)]).join("")}`;

/** Null for someone who gave neither a website nor an account. */
export async function firstPipeline(db: SupabaseClient, userId: string): Promise<FirstPipeline | null> {
	const [profile, connections, pipelines, users] = await Promise.all([
		readProfile(db, userId),
		db.from("user_social_connections").select("id, platform, display_name, profile_url").eq("user_id", userId).order("created_at").limit(50),
		db.from("pipeline_configs").select("id, name, sort_order, generation_settings").eq("user_id", userId),
		db.from("users").select("goals").eq("id", userId),
	]);
	const accounts = rowsOf<Account>(connections).slice(0, ACCOUNTS);
	const theirs = rowsOf<{ id: string; name: string; sort_order: number | null; generation_settings: Record<string, unknown> | null }>(pipelines);
	const name = firstPipelineName(accounts, profile.website);
	if (!name) return null;

	const kept = theirs.find((p) => p.generation_settings?.fromSignUp === true);
	const settings = kept?.generation_settings ?? { ...MARK, publishingProfiles: accounts.map((a) => accountCard(`pp_${a.id}`, { id: a.id, name: a.display_name ?? "", platform: a.platform ?? "" })) };
	const pipeline =
		kept ??
		rowsOf<{ id: string; name: string }>(
			await db
				.from("pipeline_configs")
				.insert({ user_id: userId, name, generation_settings: settings, sort_order: Math.max(-1, ...theirs.map((p) => p.sort_order ?? 0)) + 1 })
				.select("id, name"),
		)[0];

	let plan = await planOfPipeline(db, pipeline.id);
	if (!plan) {
		plan = planAddress(name);
		await connectPlan(db, userId, pipeline.id, { plan });
	}
	// Set last, so without it an earlier try stopped before the end.
	if (!settings.agent) {
		const pageId = await promotionPageId(db, plan);
		if (!pageId) throw new Error("the plan page was not made");
		// The plan has the accounts: connectPlan starts one from the pipeline's.
		await changeResearch(db, pageId, { website: profile.website, goals: goalsIn(rowsOf<{ goals: unknown }>(users)[0]?.goals), industry: profile.industries[0] ?? "", area: mainArea(profile) });
		// The pipeline's ideas and post texts follow the plan once it is written.
		rowsOf(await db.from("pipeline_configs").update({ generation_settings: { ...settings, agent: { steerList: { where: "account", listId: pageSteerId(pageId) } } } }).eq("id", pipeline.id).select("id"));
	}
	if (profile.website) await addTheirSite(db, userId, pipeline.id, profile.website);
	return { pipelineId: pipeline.id, name: pipeline.name, plan };
}

/** Their website as one of its sources, read by their own open editor. The pipeline is good without it. */
async function addTheirSite(db: SupabaseClient, userId: string, pipelineId: string, url: string): Promise<void> {
	try {
		if (rowsOf(await db.from("pipeline_website_sources").select("id").eq("pipeline_id", pipelineId).limit(1)).length > 0) return;
		const source = await addWebsite(db, { pipelineId, userId, url, mode: "page" });
		// With no tab to read it, it waits for Refresh in Sources instead of showing a failure.
		if (await hasIdleOwnerTab(db, userId)) waitUntil(refreshWebsiteSource(db, source).catch((err) => console.warn("[onboarding] website not read:", err instanceof Error ? err.message : err)));
	} catch (err) {
		console.warn("[onboarding] website not added:", err instanceof Error ? err.message : err);
	}
}
