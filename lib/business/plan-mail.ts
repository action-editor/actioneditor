/**
 * What a person's email updates tell of their plan pages, as text fields on the newsletter's list:
 * plan_1_… of the plan they put first (Research → Email updates), up to plan_5_… (docs/marketing-fields.md).
 * One email with these fields in it shows whoever reads it their own plans. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { announceMarketingEvent, type MarketingProvider } from "@/lib/marketing";
import { activeMarketingProviders } from "@/lib/marketing/providers";
import { EMAILED_MAX, type MyPlan, type MyPlans } from "@/lib/pages/my-plans";
import { myPlans } from "@/lib/pages/my-plans-store";
import { pipelineParts, VIDEO } from "@/lib/pages/plan-items";
import { signPicture } from "@/lib/pages/plan-passes";
import { planPipeline } from "@/lib/pages/plan-pipeline";
import { siteUrl } from "@/lib/site/app-origin";
import { planNews } from "./client-plan-store";

/** Videos to review that an email shows of each plan. */
const VIDEOS = [1, 2, 3] as const;
type Of<N extends number> = `video_${N}` | `video_${N}_picture` | `video_${N}_link`;
type Field = "name" | "website" | "link" | "idea" | "post" | "post_link" | "post_views" | "post_times" | "waiting" | Of<(typeof VIDEOS)[number]>;
const FIELDS: readonly Field[] = ["name", "website", "link", "idea", "post", "post_link", "post_views", "post_times", "waiting", ...VIDEOS.flatMap((n) => [`video_${n}`, `video_${n}_picture`, `video_${n}_link`] as const)];

const COUNT = "plan_count";
const SLOTS = Array.from({ length: EMAILED_MAX }, (_, i) => i + 1);
/** Every field's name on the list. Never rename one: emails name them. */
export const PLAN_FIELDS: readonly string[] = [COUNT, ...SLOTS.flatMap((slot) => FIELDS.map((field) => `plan_${slot}_${field}`))];

const LONGEST = 200;
const line = (text: string): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > LONGEST ? `${flat.slice(0, LONGEST - 1).trimEnd()}…` : flat;
};

async function mailOf(db: SupabaseClient, plan: MyPlan): Promise<Partial<Record<Field, string>>> {
	const [{ website, idea, post, waiting }, pipeline] = await Promise.all([planNews(db, plan.pageId), planPipeline(db, { id: plan.pageId, pipelineId: plan.pipelineId }, plan.id, { ...pipelineParts([]), videos: true, ideas: true })]);
	const link = siteUrl(`/plan/${plan.id}`);
	const unanswered = (pipeline?.items ?? []).filter((item) => !item.answer);
	const told: Partial<Record<Field, string>> = {
		name: line(plan.title || plan.pipeline || plan.id),
		website,
		link,
		idea: line(idea),
		post: post ? line(`${post.account}: ${post.text}`) : "",
		post_link: post?.url,
		post_views: post?.views?.toLocaleString("en-US"),
		post_times: post?.times?.toLocaleString("en-US", { maximumFractionDigits: 1 }),
		waiting: String(waiting + unanswered.length),
	};
	const videos = unanswered.flatMap(({ key, title }) => (key.startsWith(VIDEO) ? [{ title, id: key.slice(VIDEO.length) }] : []));
	for (const n of VIDEOS) {
		const video = videos[n - 1];
		if (!video) break;
		told[`video_${n}`] = line(video.title);
		told[`video_${n}_picture`] = siteUrl(`/api/plan-picture/${signPicture(video.id)}`);
		// Opens the page at the video, where it is approved: mail scanners open links, so a link itself answers nothing.
		told[`video_${n}_link`] = `${link}#video-${video.id}`;
	}
	return told;
}

/** Every field, those of a slot without a plan empty. */
export async function planFields(db: SupabaseClient, mine: Pick<MyPlans, "plans" | "emailed">): Promise<Array<{ name: string; value: string }>> {
	const plans = mine.emailed.flatMap((id) => mine.plans.find((p) => p.pageId === id) ?? []);
	const told = await Promise.all(plans.map((plan) => mailOf(db, plan)));
	return [{ name: COUNT, value: String(plans.length) }, ...SLOTS.flatMap((slot) => FIELDS.map((field) => ({ name: `plan_${slot}_${field}`, value: told[slot - 1]?.[field] ?? "" })))];
}

/** Brings the newsletter's list up to date with someone's plans; nothing of anyone who did not say yes to it. Never throws. */
export async function announcePlans(db: SupabaseClient, userId: string, providers: readonly MarketingProvider[] = activeMarketingProviders()): Promise<void> {
	if (!providers.length) return;
	try {
		const mine = await myPlans(db, userId);
		if (!mine.newsletter) return;
		const { data: user } = await db.from("users").select("email, name").eq("id", userId).maybeSingle<{ email: string | null; name: string | null }>();
		if (!user?.email) return;
		await announceMarketingEvent(db, { userId, email: user.email, name: user.name }, { type: "plans", fields: await planFields(db, mine), newsletter: true }, providers);
	} catch (err) {
		console.warn("[plans] email fields skipped", err);
	}
}
