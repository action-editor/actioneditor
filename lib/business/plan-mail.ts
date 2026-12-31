/**
 * What a person's email updates tell of their plan pages, as text fields on the newsletter's list:
 * plan_1_… of the plan they put first (Research → Email updates), up to plan_5_… (docs/marketing-fields.md).
 * One email with these fields in it shows whoever reads it their own plans, and what is new that day
 * (plan-week.ts). Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { announceMarketingEvent, type MarketingProvider } from "@/lib/marketing";
import { activeMarketingProviders } from "@/lib/marketing/providers";
import { EMAILED_MAX, type MyPlan, type MyPlans } from "@/lib/pages/my-plans";
import { myPlans } from "@/lib/pages/my-plans-store";
import { pipelineParts, VIDEO } from "@/lib/pages/plan-items";
import { signPicture } from "@/lib/pages/plan-passes";
import { planPipeline } from "@/lib/pages/plan-pipeline";
import { appOrigin, siteUrl } from "@/lib/site/app-origin";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { planNews } from "./client-plan-store";
import { type RankedPost, timesTold } from "./plan";
import { EMAILED_VIDEOS, LABELS } from "./plan-email";
import { type Day, READ_ON, type Told, today, toldOn, WHOLE_WEEK } from "./plan-week";
import { planWeeks } from "./plan-week-store";

type Of<N extends number> = `video_${N}` | `video_${N}_picture` | `video_${N}_link`;
const TEXTS = ["name", "website", "link", "idea", "post", "post_link", "post_views", "post_times", "waiting", "places", "posts", "views", "change", "best", "best_link", "best_views", "best_times", "week", "week_label", "best_label", "waiting_label", "idea_label", "post_label"] as const;
type Field = (typeof TEXTS)[number] | Of<(typeof EMAILED_VIDEOS)[number]>;
const FIELDS: readonly Field[] = [...TEXTS, ...EMAILED_VIDEOS.flatMap((n) => [`video_${n}`, `video_${n}_picture`, `video_${n}_link`] as const)];

const COUNT = "plan_count";
const NEWS = "plan_news";
const SLOTS = Array.from({ length: EMAILED_MAX }, (_, i) => i + 1);
/** Every field's name on the list. Never rename one: emails name them. */
export const PLAN_FIELDS: readonly string[] = [COUNT, NEWS, ...SLOTS.flatMap((slot) => FIELDS.map((field) => `plan_${slot}_${field}`))];

/** In the place of a picture that is not there: see-through, and a hair high at any width. */
const NO_PICTURE = "/landing/email-none.png";
const LONGEST = 200;
/** Other people's words, for the HTML of an email: BeeHiiv does not say that it makes them safe there. */
const PLAIN: Record<string, string> = { "<": "‹", ">": "›", '"': "'", "{": "(", "}": ")" };
const line = (text: string): string => {
	const flat = text.replace(/[<>"{}]/g, (c) => PLAIN[c]).replace(/\s+/g, " ").trim();
	return flat.length > LONGEST ? `${flat.slice(0, LONGEST - 1).trimEnd()}…` : flat;
};
const address = (url: string | undefined, otherwise: string): string => (url && /^https?:\/\/[^\s"'<>{}]+$/.test(url) ? url : otherwise);
const number = (n: number | null | undefined): string => n?.toLocaleString("en-US", { maximumFractionDigits: 1 }) ?? "";
const percent = (n: number | null | undefined): string => (n === null || n === undefined ? "" : `${n > 0 ? "+" : ""}${number(n)}%`);
const times = (post: RankedPost | null | undefined): string => (typeof post?.times === "number" ? number(timesTold(post.times)) : "");
const said = (post: RankedPost | null | undefined): string => (post ? line(`${post.account}: ${post.text}`) : "");
const counted = (n: number, thing: string): string => `${number(n)} ${thing}${n === 1 ? "" : "s"}`;
/** The day's numbers in one line, those that were read: "3 posts, 1,350 views, +35% from the week before". */
const weekLine = ({ posts, views, change }: Told): string => [counted(posts, "post"), ...(views === null ? [] : [counted(views, "view")]), ...(change === null ? [] : [`${percent(change)} from the week before`])].join(", ");

/** `news`: there is something of the day, or something to answer. */
async function mailOf(db: SupabaseClient, plan: MyPlan, day: Day): Promise<{ fields: Record<Field, string>; news: boolean }> {
	const [{ website, idea, post, waiting }, pipeline, weeks] = await Promise.all([
		planNews(db, plan.pageId, day),
		planPipeline(db, { id: plan.pageId, pipelineId: plan.pipelineId }, plan.id, { ...pipelineParts([]), videos: true, ideas: true }),
		planWeeks(db, plan.pageId, 3),
	]);
	const link = siteUrl(`/plan/${plan.id}`, { forOthers: true });
	const { told, news } = toldOn(day, weeks);
	const unanswered = plan.approve ? (pipeline?.items ?? []).filter((item) => !item.answer) : [];
	const toAnswer = plan.approve ? waiting + unanswered.length : 0;
	const videos = unanswered.flatMap(({ key, title }) => (key.startsWith(VIDEO) ? [{ title, id: key.slice(VIDEO.length) }] : []));
	const video = (n: (typeof EMAILED_VIDEOS)[number]): Record<string, string> => {
		const v = videos[n - 1];
		return {
			[`video_${n}`]: v ? line(v.title) : "",
			[`video_${n}_picture`]: siteUrl(v ? `/api/plan-picture/${signPicture(v.id)}` : NO_PICTURE, { forOthers: true }),
			// Opens the page at the video, where it is approved: mail scanners open links, so a link itself answers nothing.
			[`video_${n}_link`]: v ? `${link}#video-${v.id}` : link,
		};
	};
	const places = told?.platforms.map(profilePlatformLabel).join(", ") ?? "";
	const texts: Record<(typeof TEXTS)[number], string> = {
		name: line(plan.title || plan.pipeline || plan.id),
		website: line(website),
		link,
		idea: line(idea),
		post: said(post),
		// An address that is not there would break the link around it: it is the plan's own.
		post_link: address(post?.url, link),
		post_views: number(post?.views),
		post_times: times(post),
		waiting: String(toAnswer),
		places,
		posts: number(told?.posts),
		views: number(told?.views),
		change: percent(told?.change),
		best: said(told?.best),
		best_link: address(told?.best?.url, link),
		best_views: number(told?.best?.views),
		best_times: times(told?.best),
		week: told ? weekLine(told) : "",
		// Over each part of the ready-made email, and empty with it: BeeHiiv shows a field's words, and cannot hide a part for want of them.
		week_label: told ? LABELS.week(places) : "",
		best_label: told?.best ? LABELS.best : "",
		waiting_label: toAnswer ? LABELS.waiting(toAnswer) : "",
		idea_label: idea ? LABELS.idea : "",
		post_label: post ? LABELS.post : "",
	};
	return {
		fields: Object.assign(texts, ...EMAILED_VIDEOS.map(video)) as Record<Field, string>,
		news: news || toAnswer > 0 || (READ_ON[day.weekday] === WHOLE_WEEK && Boolean(idea)),
	};
}

/** Every field, those of a slot without a plan empty. */
export async function planFields(db: SupabaseClient, mine: Pick<MyPlans, "plans" | "emailed">, day: Day): Promise<Array<{ name: string; value: string }>> {
	const plans = mine.emailed.flatMap((id) => mine.plans.find((p) => p.pageId === id) ?? []);
	const told = await Promise.all(plans.map((plan) => mailOf(db, plan, day)));
	return [
		{ name: COUNT, value: String(plans.length) },
		{ name: NEWS, value: told.some((t) => t.news) ? "yes" : "" },
		...SLOTS.flatMap((slot) => FIELDS.map((field) => ({ name: `plan_${slot}_${field}`, value: told[slot - 1]?.fields[field] ?? "" }))),
	];
}

/** Brings the newsletter's list up to date with someone's plans; nothing of anyone who did not say yes to it, or without an address that is surely the site's for its links. Never throws. */
export async function announcePlans(db: SupabaseClient, userId: string, day: Day = today(), providers: readonly MarketingProvider[] = activeMarketingProviders()): Promise<void> {
	if (!providers.length || !appOrigin({ forOthers: true })) return;
	try {
		const mine = await myPlans(db, userId);
		if (!mine.newsletter) return;
		const { data: user } = await db.from("users").select("email, name").eq("id", userId).maybeSingle<{ email: string | null; name: string | null }>();
		if (!user?.email) return;
		await announceMarketingEvent(db, { userId, email: user.email, name: user.name }, { type: "plans", fields: await planFields(db, mine, day), newsletter: true }, providers);
	} catch (err) {
		console.warn("[plans] email fields skipped", err);
	}
}
