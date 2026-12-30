/**
 * Makes and keeps a person's content plan (plan.ts). Claude is asked on the site's key only when
 * they press the button. It is sent their public addresses, industry, area and goals, never a name,
 * an email or an id. What it finds out about them stays in their own row: the accounts to watch come
 * from the shared list, which has a question of its own (lookup.ts) with nothing of theirs in it.
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { FORMAT_IDS, parseFormatId } from "@/lib/inspiration/format-taxonomy";
import { type Goal, goalsIn } from "@/lib/onboarding/goals";
import { askSiteAi, SiteAiError, siteAiReady } from "@/lib/site-ai";
import { PROFILE_PLATFORMS } from "@/lib/social/typed-accounts";
import { type Asker, comingDay, line, list, object, pagesSeen, perPage, rowsIn, statesNumber, subjectOf, text, UNTRUSTED, WEB_POSTS, type WebPost, webPosts, webPostsAsk } from "./answers";
import { industryAccounts, industryFindings } from "./lookup";
import { type ContentPlan, type Finding, type KindScore, type PlanBlock, type PlanIdea, type PlanReview, type PlanState, planSteerId, type RankedPost, type Study, type Vote } from "./plan";
import { reactions, today } from "./plan-week";
import { goneQuiet, inTurn, isSmall, keepWebPosts, marketSample, type OwnProfile, ownWhere, postsToLearnFrom, shownPosts } from "./post-numbers";
import { mainArea, WORLD } from "./profile";
import { industryNames, placesById, profilePages, readProfile } from "./store";
import { SAMPLE, studyPosts } from "./study";

const PLANS = "content_plans";
const IDEAS = "content_ideas";
const MAX_IDEAS = 200;
const STALE = 10 * 60_000;
const MAX_PAGES = 8;

interface Row {
	summary: string;
	audience: string;
	todo: string[];
	study: Study | null;
	made_at: string | null;
	started_at: string | null;
}

/** Of what a query answered, or its error thrown. */
async function rowsOf<T>(query: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
	const { data, error } = await query;
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

const readRow = async (db: SupabaseClient, userId: string): Promise<Row | undefined> =>
	(await rowsOf<Row>(db.from(PLANS).select("summary, audience, todo, study, made_at, started_at").eq("user_id", userId)))[0];

export interface IdeaFilter {
	/** Words anywhere in the opening, the style or the reason. */
	search?: string;
	format?: string;
	platform?: string;
	vote?: Vote;
	limit?: number;
}

type IdeaRow = { id: string; opening: string; style: string; format: string; platform: string; why: string; source_url: string; film_by: string | null; vote: Vote; used_at: string | null; made_at: string };

/** Their ideas, the newest plan's first. */
export async function listIdeas(db: SupabaseClient, userId: string, f: IdeaFilter = {}): Promise<PlanIdea[]> {
	let q = db.from(IDEAS).select("id, opening, style, format, platform, why, source_url, film_by, vote, used_at, made_at").eq("user_id", userId);
	if (f.format) q = q.eq("format", f.format);
	if (f.platform) q = q.eq("platform", f.platform);
	if (f.vote !== undefined) q = q.eq("vote", f.vote);
	// Only letters and digits reach the filter, so a comma or a bracket cannot end it early.
	for (const word of (f.search ?? "").match(/[\p{L}\p{N}]+/gu)?.slice(0, 6) ?? []) q = q.or(`opening.ilike.%${word}%,style.ilike.%${word}%,why.ilike.%${word}%`);
	const rows = await rowsOf<IdeaRow>(q.order("made_at", { ascending: false }).order("position").limit(Math.min(f.limit ?? MAX_IDEAS, MAX_IDEAS)));
	return rows.map((r) => ({ id: r.id, opening: r.opening, style: r.style, format: parseFormatId(r.format) ?? "", platform: r.platform, why: r.why, sourceUrl: r.source_url, ...(r.film_by ? { filmBy: r.film_by } : {}), vote: r.vote, usedAt: r.used_at, madeAt: r.made_at }));
}

/** A vote, or that they started making it. False when the idea is not theirs. */
export async function changeIdea(db: SupabaseClient, userId: string, id: string, change: { vote?: Vote; used?: true }): Promise<boolean> {
	const row = { ...(change.vote === undefined ? {} : { vote: change.vote }), ...(change.used ? { used_at: new Date().toISOString() } : {}) };
	return (await rowsOf(db.from(IDEAS).update(row).eq("id", id).eq("user_id", userId).select("id"))).length > 0;
}

type WatchRow = { account_id: string; why: string };
type AccountRow = { id: string; platform: string; handle: string; profile_url: string; name: string; about: string; source_url: string; areas: string[]; style: string; last_post_on: string | null; usual_views: number | null };

async function readWatch(db: SupabaseClient, userId: string): Promise<ContentPlan["watch"]> {
	const watch = await rowsOf<WatchRow>(db.from("content_watch").select("account_id, why").eq("user_id", userId).order("position"));
	if (watch.length === 0) return [];
	const accounts = await rowsOf<AccountRow>(db.from("industry_accounts").select("id, platform, handle, profile_url, name, about, source_url, areas, style, last_post_on, usual_views").in("id", watch.map((w) => w.account_id)));
	const places = new Map((await placesById(db, [...new Set(accounts.flatMap((a) => a.areas.slice(0, 1)))])).map((p) => [p.id, p.label]));
	return watch.flatMap((w) => {
		const a = accounts.find((x) => x.id === w.account_id);
		return a ? [{ id: a.id, platform: a.platform, handle: a.handle, profileUrl: a.profile_url, name: a.name, about: a.about, sourceUrl: a.source_url, area: places.get(a.areas[0]) ?? "", style: a.style, lastPostOn: a.last_post_on ?? "", usualViews: a.usual_views ?? null, why: w.why }] : [];
	});
}

async function readWhole(db: SupabaseClient, userId: string, row: Row | undefined, filter?: IdeaFilter): Promise<ContentPlan | null> {
	if (!row?.made_at) return null;
	const [ideas, reviews, watch, rules] = await Promise.all([
		listIdeas(db, userId, filter),
		rowsOf<PlanReview>(db.from("content_reviews").select("url, read, there, works, fix").eq("user_id", userId).order("position")),
		readWatch(db, userId),
		rowsOf<{ rule: string; source_url: string }>(db.from("content_rules").select("rule, source_url").eq("user_id", userId).order("position")),
	]);
	return { summary: row.summary, audience: row.audience, reviews, watch, ideas, rules: rules.map((r) => ({ rule: r.rule, sourceUrl: r.source_url })), kinds: row.study?.kinds ?? [], todo: row.todo };
}

export const readPlan = async (db: SupabaseClient, userId: string): Promise<ContentPlan | null> => readWhole(db, userId, await readRow(db, userId));

async function setting(db: SupabaseClient, userId: string) {
	const [profile, accounts, { data: user, error }] = await Promise.all([
		readProfile(db, userId),
		profilePages(db, userId),
		db.from("users").select("email_opt_in, goals").eq("id", userId).maybeSingle<{ email_opt_in: boolean | null; goals: unknown }>(),
	]);
	if (error) throw new Error(error.message);
	return { profile, pages: [profile.website, ...accounts].filter(Boolean).slice(0, MAX_PAGES), optedIn: user?.email_opt_in === true, goals: goalsIn(user?.goals) };
}

/** `filter`: which ideas are in it. */
export async function planState(db: SupabaseClient, userId: string, filter?: IdeaFilter): Promise<PlanState> {
	const [row, { profile, pages, optedIn }, ready] = await Promise.all([readRow(db, userId), setting(db, userId), siteAiReady(db, userId, "content_plan")]);
	const industry = profile.industries[0] ?? "";
	const area = mainArea(profile);
	const [plan, market] = await Promise.all([readWhole(db, userId, row, filter), industry ? industryFindings(db, industry, area) : []]);
	const blocked: PlanBlock | null = !ready ? "unavailable" : !optedIn ? "newsletter" : !industry ? "industry" : pages.length === 0 ? "pages" : null;
	return {
		plan,
		market,
		madeAt: row?.made_at ?? null,
		running: Boolean(row?.started_at && Date.parse(row.started_at) > Date.now() - STALE),
		blocked,
		industry,
		area,
		steerId: planSteerId(userId),
	};
}

const PARTS = {
	summary: text,
	audience: text,
	reviews: list(object({ url: text, there: text, works: text, fix: text })),
	watch: list(object({ id: text, why: text })),
	ideas: list(object({ opening: text, style: text, format: text, platform: text, why: text, source_url: text, film_by: text })),
	rules: list(object({ rule: text, source_url: text })),
	todo: list(text),
	off_subject: list(text),
};

const NUMBERS = ["views", "likes", "comments", "shares"] as const;
const GOAL_WORDS: Record<Goal, string> = {
	"grow-following": "grow a following",
	"sell-products": "sell products",
	"sell-services": "sell services",
	"get-leads": "get leads: people who sign up or leave their contact details",
	"monetize-social": "earn money from social media",
};

/** Looks at which kinds of post work for the person and in their industry, for the plan they have made next, in `language`. */
export async function makeStudy(db: SupabaseClient, userId: string, language: string): Promise<void> {
	const [state, row, where] = await Promise.all([planState(db, userId), readRow(db, userId), ownWhere(db, userId)]);
	if (state.blocked) return;
	const [{ ownPosts, marketPosts }, market, trades] = await Promise.all([postsToLearnFrom(db, userId), marketSample(db, userId, [where], SAMPLE), industryNames(db, [state.industry])]);
	const study = await studyPosts((q) => askSiteAi(db, userId, "content_plan", q), { trades, own: ownPosts.flatMap((p) => p.posts), market, best: marketPosts, language, before: row?.study ?? null });
	if (study) await rowsOf(db.from(PLANS).upsert({ user_id: userId, study }, { onConflict: "user_id" }).select("user_id"));
}

/**
 * Makes a plan and keeps it, in `language` (a name such as "Spanish"). Throws `SiteAiError` for what
 * the person can be told. A plan that was there stays until a new one is whole.
 */
export async function makePlan(db: SupabaseClient, userId: string, language: string): Promise<void> {
	const [state, { profile, pages, goals }, row] = await Promise.all([planState(db, userId), setting(db, userId), readRow(db, userId)]);
	if (state.blocked) throw new SiteAiError("A plan cannot be made right now.", 409);
	const startedAt = new Date().toISOString();
	const { error: made } = await db.from(PLANS).upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
	if (made) throw new Error(made.message);
	const { data: mine, error: unclaimed } = await db
		.from(PLANS)
		.update({ started_at: startedAt })
		.eq("user_id", userId)
		.or(`started_at.is.null,started_at.lt.${new Date(Date.now() - STALE).toISOString()}`)
		.select("user_id");
	if (unclaimed) throw new Error(unclaimed.message);
	if ((mine ?? []).length === 0) throw new SiteAiError("A plan is already being made.", 409);
	let plan: Made;
	let found: WebPost[];
	try {
		const posts = await postsToLearnFrom(db, userId);
		({ plan, found } = await askForPlan(db, (q) => askSiteAi(db, userId, "content_plan", q), { industries: [state.industry], area: state.area, language, pages, goals, places: profile.places.map((p) => p.label), market: state.market, before: state.plan?.ideas ?? [], ...posts, study: row?.study?.language === language ? row.study : null, webPosts: true }));
	} catch (err) {
		const { error } = await db.from(PLANS).update({ started_at: null }).eq("user_id", userId).eq("started_at", startedAt);
		if (error) console.warn("[business] plan not freed:", error.message);
		throw err;
	}
	const { data: kept, error } = await db.rpc("save_content_plan", { p_user: userId, p_started: startedAt, p_plan: { ...plan, industry: state.industry } });
	if (error) throw new Error(error.message);
	// The plan is whole without them.
	if (kept) await keepWebPosts(db, userId, found).catch((err) => console.warn("[business] web posts not kept:", err instanceof Error ? err.message : err));
}

/** A plan as save_content_plan takes it. */
export interface Made {
	summary: string;
	audience: string;
	reviews: PlanReview[];
	watch: Array<{ account_id: string; why: string }>;
	/** `film_by`: empty for one that can be filmed any day. */
	ideas: Array<Pick<IdeaRow, "opening" | "style" | "format" | "platform" | "why" | "source_url"> & { film_by: string }>;
	rules: Array<{ rule: string; source_url: string }>;
	todo: string[];
}

export interface Ask {
	/** One, or two when the videos are to be about two things. */
	industries: string[];
	/** What the videos are to be about, as the person chose or said it. */
	direction?: { chosen: readonly string[]; words: string };
	area: string;
	language: string;
	pages: string[];
	goals: readonly Goal[];
	places: string[];
	market: Finding[];
	/** Their own newest posts, by profile. */
	ownPosts: OwnProfile[];
	/** Those of their industry that did best, the strongest first. */
	marketPosts: RankedPost[];
	/** Which kinds of post work, in the plan's language. */
	study: Study | null;
	/** Addresses among `pages` that lead to no profile, as the network says. */
	gone?: string[];
	/** Also find what pages say of the numbers of their own posts, for accounts no service reads. */
	webPosts?: boolean;
	/** Every idea they were given before, with their votes. */
	before: PlanIdea[];
}

/** Accounts to watch in one plan, and ideas that may rest on one page. */
const WATCH = 14;
const PER_PAGE = 2;
/** Accounts of the industry Claude is told of. */
const LISTED = 60;
/** How many days ahead the last day to film an idea may be. */
const FILM_WITHIN = 120;

/**
 * Pure: the accounts to watch. The ones whose posts an idea rests on (`best`) are always in it, also when
 * Claude named none of them or too many others; one it gave no reason for has none.
 */
export function watchList(chosen: Made["watch"], best: readonly string[]): Made["watch"] {
	const must = new Set(best);
	const missing = [...must].filter((id) => !chosen.some((w) => w.account_id === id)).map((id) => ({ account_id: id, why: "" }));
	let room = WATCH - must.size;
	return [...chosen.filter((w) => must.has(w.account_id) || room-- > 0), ...missing].slice(0, WATCH);
}

/** Pure: a post as one line for Claude: when, what it got, how many times the usual that is, its kind, its first words and its address, and how it is built where that is known. */
function postLine(p: RankedPost, words: number, study: Study | null, of = ""): string {
	const numbers = NUMBERS.flatMap((n) => (p[n] === null ? [] : [`${p[n]} ${n}`]));
	const built = p.built ? ` Built so: ${[p.built.opening, p.built.story, p.built.ask].filter(Boolean).join(" / ")}` : "";
	return `- ${[of, p.postedAt?.slice(0, 10), ...numbers, p.times === null ? "" : `${p.times}x`, study?.of[p.url]].filter(Boolean).join(", ")}: ${JSON.stringify(p.text.slice(0, words))} ${p.url}${built}`;
}

const NEXT = { more: "their best", less: "their weakest", try: "to try: they hardly make it" };
/** Of a post with fewer views, or likes, comments and shares where its views are not known, how it did is chance. */
const SEEN = { views: 100, reactions: 10 };
const wasSeen = (p: RankedPost): boolean => (p.views === null ? (reactions(p) ?? 0) >= SEEN.reactions : p.views >= SEEN.views);
/** Pure: how a kind of post does, as one line for Claude. `theirs`: the business's own of that kind. */
function kindLine({ name, own, market, next }: KindScore, theirs: readonly RankedPost[]): string {
	const unseen = theirs.filter(wasSeen).length * 2 < theirs.length ? ", few people saw most of them" : "";
	return `- ${name}: ${[own && `theirs ${own.times}x, ${own.posts} posts${unseen}`, market && `the industry's ${market.times}x, ${market.posts} posts`].filter(Boolean).join("; ")}${next ? ` (${NEXT[next]})` : ""}`;
}

/** The industry's accounts Claude may name: not the business's own, nor one that stopped posting or that Apify was asked for and found nothing of. Those the site's owner named come first, then those whose posts did best, and those next to nobody watches last. */
async function accountsToName(db: SupabaseClient, a: Ask, own: ReadonlySet<string>) {
	const didBest = new Set(a.marketPosts.map((p) => p.accountId));
	const found = await Promise.all(a.industries.map(async (i) => (await industryAccounts(db, i, a.area)).accounts));
	const some = inTurn(found, (o) => o.id)
		.filter((o) => !own.has(subjectOf(o.profileUrl)) && !goneQuiet(o.lastPostOn))
		.sort((x, y) => Number(y.picked ?? false) - Number(x.picked ?? false) || Number(didBest.has(y.id)) - Number(didBest.has(x.id)) || Number(isSmall(x.usualViews)) - Number(isSmall(y.usualViews)))
		.slice(0, 2 * LISTED);
	const read = some.length ? await rowsOf<{ id: string; posts_read_at: string | null }>(db.from("industry_accounts").select("id, posts_read_at").in("id", some.map((o) => o.id))) : [];
	const asked = new Set(read.filter((r) => r.posts_read_at).map((r) => r.id));
	return some.filter((o) => o.lastPostOn || didBest.has(o.id) || !asked.has(o.id)).slice(0, LISTED);
}

/** One business's plan from Claude, checked but not kept. `shown`: the posts of its industry to show with it. */
export async function askForPlan(db: SupabaseClient, askClaude: Asker, a: Ask): Promise<{ plan: Made; found: WebPost[]; offSubject: string[]; shown: RankedPost[] }> {
	const own = new Set(a.pages.map(subjectOf));
	const [trades, others] = await Promise.all([industryNames(db, a.industries), accountsToName(db, a, own)]);
	const subjects = [...(a.direction?.chosen ?? []), ...(a.direction?.words ? [a.direction.words] : [])];
	const numberOf = new Map(others.map((o, i) => [o.id, i + 1]));
	const openings = (vote: Vote) => a.before.filter((i) => i.vote === vote).slice(0, 20).map((i) => `- ${i.opening} (${i.style})`);
	const mine = a.ownPosts.map((o) => `${o.url || `Their ${o.platform} account`} (read ${o.readAt.slice(0, 10)}):\n${o.posts.map((p) => postLine(p, 100, a.study)).join("\n")}`);
	const best = a.marketPosts.map((p) => postLine(p, 200, a.study, `${numberOf.has(p.accountId) ? `account ${numberOf.get(p.accountId)}, ` : ""}${p.platform}`));
	const byHand = others.some((o) => o.picked);
	const ownOf = (kind: string) => a.ownPosts.flatMap((o) => o.posts).filter((p) => a.study?.of[p.url] === kind);
	const { json, seen, opened } = await askClaude({
		system: `You plan short videos and posts for one business, from its public pages and from what works in its industry. ${UNTRUSTED} Say only what the pages show. Never state a number, result, award or client that no page you read states. How many follow an account, a price, an address and a date come only from a page you opened now or from a list you were given: a search result can be years old. Do not put a private person's details, a phone number or an email address in the plan. A name does not tell whether someone is a he or a she: where no page says it, use the name or words that fit anyone.`,
		prompt: [
			`The business's own pages:\n${a.pages.join("\n")}`,
			`Today is ${today().date}. Industry: ${trades.join("; ")}.${a.places.length ? ` Where: ${a.places.join("; ")}.` : ""}${a.goals.length ? ` Goals: ${a.goals.map((g) => GOAL_WORDS[g]).join(", ")}.` : ""}`,
			subjects.length
				? `The person chose what their videos are to be about: ${subjects.map((s) => JSON.stringify(s)).join(" and ")}. That comes before what their pages or the industry say most about: the summary, the audience and every idea are about it, and another subject of theirs comes in only where it serves it. An account or a post below that has nothing to teach about it is left out.`
				: "",
			"Read the website first. Then open the two or three newest things it offers, whichever it has: listings, products, services, a menu, events. Go there by its own links; when none leads there, one search for the name of the business and the thing may find it. What only such a page says of one of them is what a video can be about. What a page marks as sold, rented, under contract, pending, sold out or over is not on offer any more: an idea can tell its story, and never presents it as something to buy, rent or book.",
			"Pages of social networks do not open for you, or show next to nothing: spend no read on them. For a profile of theirs without a list of posts below, one search for its address may show what is public. Another account with the same name is not theirs: leave it out.",
			`Then one or two searches for news: what changed in the last 60 days, or comes in the next 60, for this industry${a.places.length || a.area !== WORLD ? " where the business works" : ""}, such as a new law, fee or price, a deadline, a season or an event. Only a page that gives its date counts.`,
			others.length ? `Accounts in this industry (id: name, address, what they do, newest post, views a post of theirs usually gets${byHand ? "; picked: chosen by hand as the best to learn from" : ""}):\n${others.map((o, i) => `${i + 1}: ${[o.name, o.profileUrl, [o.about, o.style].filter(Boolean).join("; "), o.lastPostOn, o.usualViews === null ? "" : `${o.usualViews} views`, o.picked && "picked"].filter(Boolean).join(", ")}`).join("\n")}` : "",
			`Write in ${a.language}, in plain words, except the address and id values.`,
			"summary: two to four sentences: what to fix first, who to learn from, what to film.",
			"audience: who the videos are for, in under 15 words, as it would follow the word 'for'.",
			"reviews: one for each of their own pages, with its address exactly as given above. there: what is on it now, such as what it shows and how often it posts, one or two sentences. works: what does best on it, only as far as the pages show, otherwise empty. fix: the one change that matters most. A link of theirs to a page that does not exist is such a change. You are given pages without their scripts, so a button with no address may well work for a visitor: say nothing of it. Leave out a page you could not read.",
			a.gone?.length ? `These addresses of theirs lead to no profile, the network says. Say so in there, and in fix that the address is to be put right wherever it is given:\n${a.gone.join("\n")}` : "",
			others.length ? `watch: up to ${WATCH} of the accounts listed above that this business can learn most from.${byHand ? " Start with those marked picked." : ""}${best.length ? " Those whose posts you use in an idea are among them." : ""} One whose posts next to nobody watches has little to teach. A person or business that has several accounts there is named once, by the one with the most views. id: its number in that list. why: what to study there and how it fits this business, one sentence.` : "watch: an empty list.",
			`ideas: ten videos to make, the one to film first at the top, in different formats. opening: the exact first line to say, under 20 words. It is said word for word, so it holds nothing they think, feel, remember or like that no page states; where their own view makes the video, style asks them to put it in. It is still true months from now: a year by its number, never "this year". style: the kind of video and how to film it, under 30 words. format: the closest of ${FORMAT_IDS.join(", ")}, or empty. platform: where it fits best, one of ${PROFILE_PLATFORMS.map((p) => p.id).join(", ")}. Build most ideas on something only this business has (one of the things it offers now, a client story, a skill, a place it knows), or on a post or account named here; advice that would suit any business comes last. why: why to test it, one sentence. source_url: the address of the page that shows it works, or empty when it is your own judgement; then say nothing in why that needs a source. No more than ${PER_PAGE} ideas rest on the same page, unless it is one of their own. No idea breaks a rule you list under rules, in its opening or its style.`,
			`One or two of the ideas are about the news you found, when it matters to the people the videos are for: what it means for them, with the page that says it as source_url; none when nothing you found does. film_by: for an idea that is worth less after a certain day, the last day to have it filmed, as YYYY-MM-DD and no more than ${FILM_WITHIN} days from today; empty for every other idea.`,
			"todo: up to five things only the owner of this business can do before or while these videos are made, the most pressing first, one sentence each, starting with what to do: such as putting right an address that leads nowhere, filming one thing named above, asking a client whether their story may be told, or giving a price or a date that no page states. Nothing somebody else could do for them, and nothing they have to pay for.",
			"rules: up to six rules for this industry and place that a video must keep, such as advertising law, licensing or platform rules, only from an official page or a professional body you read now, the ones that matter most to a video first, such as who must be named and what must never be said. rule: one sentence. source_url: that page.",
			a.market.length ? `Working in this industry now, from pages read before:\n${a.market.map((m) => `- ${m.what} (${m.sourceUrl})`).join("\n")}` : "",
			a.webPosts ? webPostsAsk("of their own profiles above") : "",
			a.study?.kinds.length ? `Which kinds of post work (x: the middle of how many times its account's usual a post of that kind gets; only kinds of five posts or more are here):\n${a.study.kinds.map((k) => kindLine(k, ownOf(k.name))).join("\n")}\nSay in the summary, with its number, which kind does best for them. Name one to make less of only where a line says it is their weakest: a kind at about 1x gets what they usually get, which is neither good nor bad. Where a line says that few people saw most of them, call it a first sign to test, not proof. Make at least two ideas of their best kind, one of the kind to try, and none of their weakest.` : "",
			mine.length ? `Their own newest posts, profile by profile (x: times what that profile usually gets; then the kind of post, where it is known):\n${mine.join("\n\n")}\nSay in works which kind of post does best and by how much, but compare two kinds only when at least five posts of each are listed. Say in fix when their titles or captions tell a stranger nothing, such as an address or a name alone, when one video is up more than once, or when a profile stopped posting. Where a post holds news of theirs that deserves a video of its own, such as something sold, opened, won, finished or made cheaper, make that an idea. When one of their posts got at least twice their usual, one idea does the same again with something else of theirs, with that post as source_url.` : "",
			best.length ? `Posts of accounts in this industry that did best, the strongest first${byHand ? " and those of the picked accounts before others as strong" : ""} (x: times what that account usually gets; without it, the numbers a page gave; then the kind of post, where it is known, and after the address how the video is built: how it starts, what it goes through, what it asks for):\n${best.join("\n")}\nTake four to six ideas from these, each from a different post: first from posts about a place, a product or a service this business has too, then from those with the most views and comments. Use the way it was filmed for something of its own, with that post as source_url, and say in why what it did and what it got. Where the line says how it is built, style says how to build theirs the same way: the same kind of start, order and ending, in words of your own. Leave out a post that has nothing to teach here.\noff_subject: the addresses of those posts that nobody in this industry could learn from, such as family news, a private occasion or another subject; of those about something this business does not sell or its videos are not to be about, such as homes to rent for someone who sells homes; and of those whose offer looks untrue, such as a price far below what such a thing costs there. An empty list when there are none.` : "off_subject: an empty list.",
			openings(1).length ? `They liked these ideas. Make more in that spirit:\n${openings(1).join("\n")}` : "",
			openings(-1).length ? `They turned these down. Leave out ideas like them:\n${openings(-1).join("\n")}` : "",
			a.before.length ? `Do not repeat an opening they were already given:\n${a.before.slice(0, 60).map((i) => `- ${i.opening}`).join("\n")}` : "",
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: object(a.webPosts ? { ...PARTS, posts: WEB_POSTS } : PARTS),
		maxFetches: 16,
		maxSearches: 10,
		maxTokens: 20_000,
		effort: "medium",
		pageTokens: 5000,
		timeoutMs: 240_000,
		fresh: true,
	});
	const said = (json ?? {}) as Record<string, unknown>;
	const rows = (name: string, max: number) => rowsIn(json, name, max);
	const given = pagesSeen(seen);
	const source = (v: unknown) => (typeof v === "string" && v.length <= 500 && given(v) ? v : "");
	const reviews = rows("reviews", 20);
	const picked = new Set<string>();
	const platforms = new Set(PROFILE_PLATFORMS.map((p) => p.id));
	// Read now: opened, or its posts are in the list. Of any other page Claude saw what a search kept, at some time.
	const sure = new Set([...opened, ...a.ownPosts.map((o) => o.url), ...(a.gone ?? [])].filter(Boolean).map(subjectOf));
	const about = new Set(seen.map(subjectOf));
	// Pages the shared search was given, and posts read with their numbers: their addresses are known.
	const known = new Set([...a.market.map((m) => m.sourceUrl), ...[...a.ownPosts.flatMap((o) => o.posts), ...a.marketPosts].map((p) => p.url)].filter(Boolean));
	const off = [...new Set((Array.isArray(said.off_subject) ? said.off_subject : []).filter((url): url is string => a.marketPosts.some((p) => p.url !== "" && p.url === url)))];
	const ideas = perPage(rows("ideas", 10).flatMap((i) => {
		const said = line(i.opening, 200);
		// Marks around the whole line go; a line that quotes someone keeps its own.
		const opening = said.match(/^["“]([^"“”]+)["”]$/)?.[1] ?? said;
		const source_url = known.has(line(i.source_url, 500)) ? line(i.source_url, 500) : source(i.source_url);
		return opening ? [{ opening, style: line(i.style, 260), why: line(i.why, 300), format: parseFormatId(line(i.format, 40)) ?? "", platform: platforms.has(line(i.platform, 20)) ? line(i.platform, 20) : "", source_url, film_by: (given(source_url) && comingDay(i.film_by, FILM_WITHIN)) || "" }] : [];
	}), PER_PAGE, (url) => own.has(subjectOf(url)));
	const shown = shownPosts(a.marketPosts, ideas.map((i) => i.source_url), off);
	const teaches = new Set(shown.flatMap((p) => (ideas.some((i) => i.source_url !== "" && i.source_url === p.url) ? [p.accountId] : [])));
	const plan: Made = {
		summary: line(said.summary, 900),
		audience: line(said.audience, 160).replace(/[.]$/, ""),
		reviews: a.pages.map((url) => {
			const r = reviews.find((x) => typeof x.url === "string" && subjectOf(x.url) === subjectOf(url));
			const now = sure.has(subjectOf(url));
			const read = Boolean(r) && (now || about.has(subjectOf(url)));
			const fact = (value: unknown, max: number) => (now || !statesNumber(line(value, max), a.pages) ? line(value, max) : "");
			return { url, read, there: read ? fact(r?.there, 400) : "", works: read ? fact(r?.works, 300) : "", fix: read ? line(r?.fix, 300) : "" };
		}),
		watch: watchList(rows("watch", 20).flatMap((w) => {
			const account = others[Number(w.id) - 1];
			if (!account || picked.has(account.id)) return [];
			picked.add(account.id);
			return [{ account_id: account.id, why: line(w.why, 300) }];
		}), others.filter((o) => teaches.has(o.id)).map((o) => o.id)),
		ideas,
		// A rule nobody can check is not one to film by.
		rules: rows("rules", 6).flatMap((r) => (line(r.rule, 300) && source(r.source_url) ? [{ rule: line(r.rule, 300), source_url: source(r.source_url) }] : [])),
		todo: (Array.isArray(said.todo) ? said.todo : []).map((t) => line(t, 240)).filter(Boolean).slice(0, 5),
	};
	if (!plan.summary || plan.ideas.length === 0) throw new Error("the plan came back empty");
	return { plan, found: a.webPosts ? webPosts(json, seen) : [], offSubject: off, shown };
}
