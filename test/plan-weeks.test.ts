/**
 * The numbers of a plan's accounts, week by week: what the posts of seven days add up to and are compared
 * with, and the readings nobody presses a button for. One network a weekday, once a week, only where the site
 * and the plan's own people turned them on, on their key and under their limit; Apify says when one is over.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { BLOCK_VIEWS } from "../components/pages/block-views";
import { readApifyRun, startApifyPosts } from "../integrations/apify";
import { dayOfPlan, type PlanResearch } from "../lib/business/client-plan";
import { runResearchStep, shownResearch } from "../lib/business/client-plan-store";
import { finishReading, startReadings, switchWeekly, weeklyState } from "../lib/business/plan-readings";
import { addDays, bestOf, dayOf, growth, monthlyUsd, type PlanWeek, READ_ON, today, toldOn, totals, turnOf, WHOLE_WEEK } from "../lib/business/plan-week";
import { planWeeks, weekOf } from "../lib/business/plan-week-store";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";
import messages from "../lib/i18n/messages/en";
import { readingOf, signReading } from "../lib/pages/plan-passes";
import { setSiteSettingsSnapshot, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OTHER, OWN_PAGE, PIPELINE, planWorld, useSite, VIEWER } from "./helpers/plan-world";

const KEY = "apify_api_0123456789abcdefghij";
const [MONDAY, TUESDAY, WEDNESDAY, THURSDAY, FRIDAY] = [0, 1, 2, 3, 4].map((n) => dayOf(addDays(today().week, n)));
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

test("a week begins on Monday, and a day is the one of the zone it is asked for", () => {
	assert.deepEqual([dayOf("2026-12-28"), dayOf("2027-01-03").week, dayOf("2027-01-03").weekday, dayOf("2027-01-04").week], [{ date: "2026-12-28", weekday: 1, week: "2026-12-28" }, "2026-12-28", 0, "2027-01-04"]);
	const at = new Date("2026-12-28T03:00:00Z");
	assert.deepEqual([today("America/New_York", at).date, today("UTC", at).date, today("Pacific/Auckland", at).date, today("Nowhere/Else", at).date, today(undefined, at).date], ["2026-12-27", "2026-12-28", "2026-12-28", "2026-12-28", "2026-12-28"]);
	assert.deepEqual([MONDAY, TUESDAY, WEDNESDAY, THURSDAY, FRIDAY].map((d) => READ_ON[d.weekday]), ["facebook", "tiktok", "youtube", "instagram", WHOLE_WEEK]);
	const list = ["a", "b", "c", "d", "e", "f", "g"];
	const next = dayOf(addDays(MONDAY.date, 7));
	assert.equal(new Set([MONDAY, TUESDAY, next].map((d) => turnOf(list, d))).size, 2, "Tuesday's is next Monday's");
	assert.notEqual(turnOf(list, MONDAY), turnOf(list, TUESDAY));
	assert.equal(turnOf([], MONDAY), undefined);
});

const row = (account_id: string, n: number, over = {}) => ({ account_id, post_id: `${account_id}${n}`, url: `https://x.example/${account_id}${n}`, text: `Post ${n}`, posted_at: ago(n), views: 100 as number | null, likes: 10 as number | null, comments: 1 as number | null, shares: null as number | null, via: "apify", read_at: ago(0), ...over });
const typed = (platform: string, handle: string) => ({ platform, handle, profileUrl: `https://www.${platform}.com/${platform === "tiktok" || platform === "youtube" ? "@" : ""}${handle}` });

test("a week is what was posted in seven days, with the post that beat its account's usual", () => {
	const accounts = [typed("tiktok", "jane"), typed("tiktok", "private"), typed("instagram", "jane")];
	const rows = [row("tiktok:jane", 1, { views: 900 }), row("tiktok:jane", 3), row("tiktok:jane", 6), row("tiktok:jane", 8, { views: 5000 }), row("tiktok:jane", 20), row("instagram:jane", 30, { views: null })];
	const week = weekOf("tiktok", accounts, rows);
	assert.deepEqual([week?.accounts, week?.posts, week?.views, week?.likes, week?.comments, week?.shares], [["jane"], 3, 1100, 30, 3, null]);
	assert.deepEqual([week?.best?.url, week?.best?.times, week?.best?.account], ["https://x.example/tiktok:jane1", 9, "jane"]);
	// An account that was read and posted nothing did nothing; one nobody could read says nothing.
	const quiet = weekOf("instagram", accounts, rows);
	assert.deepEqual([quiet?.posts, quiet?.views, quiet?.best], [0, null, null]);
	assert.equal(weekOf("youtube", accounts, rows), null);
	assert.equal(weekOf("tiktok", accounts, rows.slice(5)), null);
	// None beat the usual: the most seen, compared with nothing.
	const flat = weekOf("tiktok", accounts, [row("tiktok:jane", 1, { views: 40 }), row("tiktok:jane", 2, { views: 50 }), row("tiktok:jane", 9), row("tiktok:jane", 10)]);
	assert.deepEqual([flat?.best?.views, flat?.best?.times], [50, null]);
});

const week = (platform: string, at: string, over: Partial<PlanWeek> = {}): PlanWeek => ({ platform, week: at, readAt: `${at}T12:00:00Z`, accounts: ["jane"], posts: 2, views: 100, likes: 10, comments: 2, shares: null, best: null, ...over });

test("a week is compared with the one before of the same accounts, by views or else by likes, comments and shares", () => {
	const [now, before] = [MONDAY.week, addDays(MONDAY.week, -7)];
	assert.equal(growth([week("tiktok", now, { views: 135 })], [week("tiktok", before)]), 35);
	assert.equal(growth([week("tiktok", now, { views: 50 })], [week("tiktok", before)]), -50);
	assert.equal(growth([week("facebook", now, { views: null, likes: 22 })], [week("facebook", before, { views: null })]), 100);
	// Both networks together; one that is new this week is left out of it.
	assert.equal(growth([week("tiktok", now, { views: 300 }), week("instagram", now, { views: 900 })], [week("tiktok", before)]), 200);
	assert.deepEqual([growth([week("tiktok", now)], []), growth([week("tiktok", now, { accounts: ["jane", "two"] })], [week("tiktok", before)]), growth([week("tiktok", now)], [week("tiktok", before, { views: 0, likes: 0, comments: 0 })])], [null, null, null]);
	assert.deepEqual(totals([week("a", now), week("b", now, { views: null, shares: 4 })], 9), { posts: 9, views: 100, likes: 20, comments: 4, shares: 4 });
	const best = (times: number | null, views: number) => ({ accountId: "", account: "jane", platform: "", url: `u${views}`, text: "", postedAt: null, views, likes: null, comments: null, shares: null, times, sourceUrl: "" });
	assert.equal(bestOf([week("a", now, { best: best(2, 10) }), week("b", now, { best: best(9, 5) }), week("c", now, { best: best(null, 999) })])?.url, "u5");
	assert.equal(bestOf([week("a", now)]), null);
});

test("an update tells of its day's network, the last of the week of them all, and no number of an older week", () => {
	const last = addDays(MONDAY.week, -7);
	const weeks = [week("facebook", MONDAY.week, { views: 400, posts: 4 }), week("tiktok", MONDAY.week, { views: 200, posts: 1 }), week("facebook", last), week("tiktok", last)];
	const of = (day: typeof MONDAY, from = weeks) => {
		const { told, news } = toldOn(day, from);
		return [told?.platforms.join(), told?.posts, told?.views, told?.change, news];
	};
	assert.deepEqual(of(MONDAY), ["facebook", 4, 400, 300, true]);
	assert.deepEqual(of(TUESDAY), ["tiktok", 1, 200, 100, true]);
	// Nothing of the day's own: what there is of this week, which is no news.
	assert.deepEqual(of(WEDNESDAY), ["facebook,tiktok", 5, 600, 200, false]);
	assert.deepEqual(of(FRIDAY), ["facebook,tiktok", 5, 600, 200, true]);
	assert.deepEqual(of(MONDAY, weeks.slice(2)), [undefined, undefined, undefined, undefined, false]);
});

test("a plan is as new as the later of its research and the posts read since", () => {
	const of = (madeAt: string, postsAt?: string) => dayOfPlan({ madeAt, report: { postsAt } as PlanResearch["report"] });
	assert.deepEqual([of("2026-12-20T00:00:00Z"), of("2026-12-20T00:00:00Z", "2026-12-28T00:00:00Z"), of("2026-12-20T00:00:00Z", "2026-12-01T00:00:00Z")], ["2026-12-20T00:00:00Z", "2026-12-28T00:00:00Z", "2026-12-20T00:00:00Z"]);
});

/** The block as a plan's page draws it. `waits`: for someone who is told what an empty block waits for. */
const drawn = (weeks: PlanWeek[], { waits = false, ...props }: Record<string, unknown> = {}) => {
	const block = () => BLOCK_VIEWS["plan-numbers"]({ id: "n", props: { title: "By week", ...props }, context: { plan: { weeks, waits } } as never }) as ReactNode;
	return renderToStaticMarkup(createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages } as never, createElement(block)));
};

test("the block shows each network's last week, how it compares and every number in a table", () => {
	const [now, before, old] = [0, 7, 28].map((n) => addDays(MONDAY.week, -n));
	const best = { accountId: "", account: "jane", platform: "tiktok", url: "https://www.tiktok.com/@jane/video/1", text: "", postedAt: null, views: 900, likes: null, comments: null, shares: null, times: 9, sourceUrl: "" };
	const weeks = [week("tiktok", now, { views: 13500, best }), week("instagram", now, { posts: 0, views: null, likes: null, comments: null }), week("tiktok", before, { views: 10000 }), week("tiktok", old, { views: 700 })];
	const html = drawn(weeks);
	assert.equal(html.match(/class="ael-cp-card"/g)?.length, 2);
	for (const words of ["By week", "<strong>14K</strong> views", "+35% from the week before", "2 posts · 10 likes · 2 comments", "Nothing was posted.", "9× this account&#x27;s usual", 'href="https://www.tiktok.com/@jane/video/1"', "Every week as a table"]) assert.ok(html.includes(words), words);
	// A column for every week in between, also one that was not read; the tallest is the most.
	const columns = html.match(/<ol>.*?<\/ol>/)?.[0] ?? "";
	assert.deepEqual([columns.match(/<li/g)?.length, columns.match(/height:/g)?.length, columns.includes("height:100%"), columns.match(/data-last/g)?.length], [5, 3, true, 1]);
	assert.equal(html.match(/<tr>/g)?.length, 1 + weeks.length);
	// Dates from the first week to the last, in plain spaces: the server's thin ones would differ from the browser's.
	assert.match(html, /Week by week, \w{3} \d+ – (\w{3} )?\d+/);
	assert.ok(html.includes("<td>13,500</td>") && html.includes("<td>–</td>"));
	// No more weeks than the block is set to, and no columns of a single one.
	assert.equal(drawn(weeks, { max: 2 }).match(/<tr>/g)?.length, 4);
	assert.ok(!drawn(weeks, { max: 1 }).includes("<ol>"));
	// Without a number yet it is there only for whoever can do something about it.
	assert.equal(drawn([]), "");
	assert.match(drawn([], { waits: true }), /By week.*Analysis/s);
	// Weeks in which nothing was posted are no news to a visitor; whoever works on the plan sees they were read.
	const silent = [week("youtube", now, { posts: 0, views: null, likes: null, comments: null })];
	assert.equal(drawn(silent), "");
	assert.match(drawn(silent, { waits: true }), /By week.*Nothing was posted\./s);
});

let db: FakeTables;
let restore: () => void;
let apify: Array<{ path: string; query: URLSearchParams; key: string; body: Record<string, unknown> }> = [];
let told: Array<Record<string, string>> = [];
/** What Apify says of a run, and what it read. */
let run: { status: string; items: unknown[] };
let starts: number;

const tiktok = (name: string, n: number, playCount: number) => ({ id: `${name}${n}`, webVideoUrl: `https://www.tiktok.com/@${name}/video/${n}`, text: `Tour ${n}`, createTimeISO: ago(n), playCount, diggCount: 5, commentCount: 1, shareCount: 0, authorMeta: { name } });
/** One moment for all: those found last are read first. */
const FOUND = ago(9);
const industry = (id: string, handle: string) => ({ id, platform: "tiktok", handle, profile_url: `https://www.tiktok.com/@${handle}`, name: handle, about: "", source_url: "", industries: ["real-estate"], areas: ["world"], area: null, style: "", last_post_on: "", found_at: FOUND, posts_read_at: null });

beforeEach(async () => {
	db = planWorld();
	Object.assign(db.tables, {
		plan_numbers: [],
		site_industries: [{ id: "real-estate", label: "Real estate" }],
		places: [],
		industry_accounts: [industry("i1", "nychomes"), industry("i2", "nyctours"), industry("i3", "third")],
		industry_posts: [],
		industry_searches: [],
		content_watch: [],
		marketing_subscriptions: [MAKER, VIEWER].map((user_id) => ({ user_id, provider: "beehiiv", external_id: `sub-${user_id}`, status: "active", status_at: null })),
		plan_research: [{ page_id: CLIENT_PAGE, website: "https://homes.com", accounts: [typed("tiktok", "Jane"), typed("facebook", "jane")], goals: [], offered: [], chosen: [], words: "", made_for: null, industry: "real-estate", area: "world", posts: [row("facebook:jane", 2)], report: { ideas: [], reviews: [], ownPosts: [], marketPosts: [] }, made_at: ago(3), started_at: null, weekly_usd: null, weekly_by: null }],
	});
	const user = (id: string) => db.tables.users.find((u) => u.id === id) ?? {};
	Object.assign(user(MAKER), { email_plans: [CLIENT_PAGE] });
	Object.assign(user(VIEWER), { email_opt_in: true });
	[apify, told, starts] = [[], [], 0];
	run = { status: "SUCCEEDED", items: [tiktok("jane", 1, 900), tiktok("jane", 2, 100), tiktok("jane", 9, 100), tiktok("jane", 10, 100), tiktok("nychomes", 1, 50), { error: "private" }] };
	restore = useSite(
		() => db,
		async (request) => {
			const url = new URL(request.url);
			if (url.origin === "https://api.beehiiv.com") {
				const body = (await request.json()) as { custom_fields: Array<{ name: string; value: string }> };
				told.push({ to: url.pathname.split("/").at(-1) ?? "", ...Object.fromEntries(body.custom_fields.map((f) => [f.name, f.value])) });
				return Response.json({ data: { id: "sub", status: "active" } });
			}
			assert.equal(url.origin, "https://api.apify.com");
			const key = request.headers.get("authorization") ?? "";
			assert.ok(!request.url.includes(KEY), "no key in an address");
			apify.push({ path: url.pathname, query: url.searchParams, key, body: request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {} });
			if (url.pathname.endsWith("/runs")) {
				// One somebody waits for tells nobody when it is over.
				if (!url.searchParams.has("webhooks")) return Response.json({ data: { id: "run-now", status: "READY", defaultDatasetId: "set-1" } }, { status: 201 });
				starts += 1;
				return Response.json({ data: { id: `run-${starts}` } }, { status: 201 });
			}
			if (url.pathname.includes("/actor-runs/")) return Response.json({ data: { id: url.pathname.split("/").at(-1), status: run.status, defaultDatasetId: "set-1" } });
			return Response.json(run.items);
		},
	);
	Object.assign(process.env, { BEEHIIV_API_KEY: "key", BEEHIIV_PUBLICATION_ID: "pub_1", BEEHIIV_WEBHOOK_TOKEN: "token", MARKETING_PROVIDERS: "beehiiv" });
	db.client.rpc = async () => ({ data: db.tables.industry_accounts, error: null });
	await saveProviderConnection(db.client, MAKER, "apify", { apiKey: KEY }, { accountId: "a" });
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, planUpdates: true });
});
afterEach(() => {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	restore();
});

const research = () => db.tables.plan_research[0] as Record<string, unknown> & { posts: Array<Record<string, unknown>> };
const numbers = () => db.tables.plan_numbers as Array<Record<string, unknown>>;
const turnOn = (usd = 20, who = MAKER) => switchWeekly(db.client, who, CLIENT_PAGE, usd);

test("nobody's posts are read unless the site and the plan's own people said so, and only for those the updates go to", async () => {
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 0, "the plan has it off");
	await turnOn();
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	await startReadings(db.client, MAKER, TUESDAY);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, planUpdates: true });
	// Someone without the newsletter, and someone whose plans do not have it on.
	await startReadings(db.client, EDITOR, TUESDAY);
	await startReadings(db.client, OTHER, TUESDAY);
	// The plan has no account there, and nothing is read on the last day or the weekend.
	for (const day of [WEDNESDAY, THURSDAY, FRIDAY, dayOf(addDays(FRIDAY.date, 1))]) await startReadings(db.client, MAKER, day);
	assert.deepEqual([starts, numbers().length], [0, 0]);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 1);
});

test("a network is read once a week, whoever's update asks first, within a cost that is set beforehand", async () => {
	await turnOn();
	await Promise.all([startReadings(db.client, MAKER, TUESDAY), startReadings(db.client, VIEWER, TUESDAY)]);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 1);
	const [{ path, query, key, body }] = apify;
	assert.deepEqual([path, key, body], ["/v2/acts/clockworks~tiktok-scraper/runs", `Bearer ${KEY}`, { profiles: ["jane", "nychomes", "nyctours"], resultsPerPage: 16 }]);
	// The scraper takes no run that may cost less than half a dollar.
	assert.equal(query.get("maxTotalChargeUsd"), "0.500");
	const [hook] = JSON.parse(atob(query.get("webhooks") ?? "")) as Array<{ eventTypes: string[]; requestUrl: string }>;
	assert.equal(hook.eventTypes.length, 4);
	const name = hook.requestUrl.replace("https://site.example/api/plan-read/", "");
	assert.deepEqual(readingOf(name), { reading: numbers()[0].reading, date: TUESDAY.date });
	assert.deepEqual([readingOf(`${name}x`), readingOf("a.b")], [null, null]);
	assert.deepEqual([numbers()[0].platform, numbers()[0].week, numbers()[0].run_id, numbers()[0].paid_by, numbers()[0].market], ["tiktok", TUESDAY.week, "run-1", MAKER, ["i1", "i2"]]);
	assert.ok(Math.abs((numbers()[0].usd as number) - (3 * 16 * 0.0037 + 0.001)) < 1e-9);
	// The accounts of the industry wait for their next turn, and another plan's reading takes the others.
	assert.deepEqual(db.tables.industry_accounts.map((a) => Boolean(a.posts_read_at)), [true, true, false]);
	// Monday has its own.
	await startReadings(db.client, MAKER, MONDAY);
	assert.deepEqual(numbers().map((r) => r.platform), ["tiktok", "facebook"]);
	assert.equal(apify.at(-1)?.query.get("maxTotalChargeUsd"), "0.089");
});

test("a reading that would go over the limit, or whose payer has no key or no longer has the plan, is not started", async () => {
	await turnOn(1);
	numbers().push({ page_id: CLIENT_PAGE, platform: "tiktok", week: addDays(TUESDAY.week, -7), started_at: ago(7), read_at: ago(7), usd: 0.9, reading: null, posts: 1 });
	await startReadings(db.client, MAKER, TUESDAY);
	assert.deepEqual([starts, numbers().length], [0, 1]);
	// What was used more than 30 days ago does not count.
	numbers()[0].started_at = ago(31);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 1);
	await saveProviderConnection(db.client, EDITOR, "apify", { apiKey: KEY }, { accountId: "b" });
	await turnOn(20, EDITOR);
	db.tables.pipeline_shares = db.tables.pipeline_shares.filter((s) => s.user_id !== EDITOR);
	await startReadings(db.client, MAKER, MONDAY);
	db.tables.pipeline_shares.push({ pipeline_id: PIPELINE, user_id: EDITOR, role: "viewer", pipeline: { id: PIPELINE, user_id: MAKER } });
	await startReadings(db.client, MAKER, MONDAY);
	assert.equal(starts, 1);
	research().weekly_by = OTHER;
	await startReadings(db.client, MAKER, MONDAY);
	assert.equal(starts, 1);
});

test("a key somebody shared pays for no reading that nobody pressed a button for", async () => {
	const share = { id: "k1", owner_id: MAKER, user_id: EDITOR, provider: "apify", in_use: true };
	db.tables.user_key_shares = [share];
	await assert.rejects(turnOn(5, EDITOR), /apify/);
	assert.equal((await weeklyState(db.client, EDITOR, CLIENT_PAGE)).hasApify, false);
	// Nor one they chose after turning it on with a key of their own.
	share.in_use = false;
	await saveProviderConnection(db.client, EDITOR, "apify", { apiKey: KEY }, { accountId: "b" });
	await turnOn(5, EDITOR);
	share.in_use = true;
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 0);
	share.in_use = false;
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 1);
});

/** What Apify calls when a run is over; whatever it says beside that is not believed. */
const hear = async (day = TUESDAY) => {
	const { POST } = await import("../app/api/plan-read/[name]/route");
	return ask(POST, "POST", { name: signReading(String(numbers()[0]?.reading ?? "none"), day.date) }, null, { resource: { defaultDatasetId: "someone-else's" } });
};

test("once Apify says a reading is over, its numbers are kept, shown and in the emails of everyone who has the plan", async () => {
	await turnOn();
	await startReadings(db.client, MAKER, TUESDAY);
	const reading = String(numbers()[0].reading);
	run.status = "RUNNING";
	assert.equal(await finishReading(db.client, reading, TUESDAY), "wait");
	run.status = "SUCCEEDED";
	assert.equal(await finishReading(db.client, reading, TUESDAY), "done");
	assert.equal(apify.at(-1)?.path, "/v2/datasets/set-1/items");
	const [w] = await planWeeks(db.client, CLIENT_PAGE);
	assert.deepEqual([w.platform, w.week, w.accounts, w.posts, w.views, w.best?.times, w.best?.account], ["tiktok", TUESDAY.week, ["Jane"], 2, 1000, 9, "Jane"]);
	assert.equal(numbers()[0].usd, 3 * 16 * 0.0037 + 0.001, "what it may have cost stays");
	// The account's posts take the place of its own; those of the other networks stay.
	assert.deepEqual([...new Set(research().posts.map((p) => p.account_id))].sort(), ["facebook:jane", "tiktok:Jane"]);
	assert.deepEqual(db.tables.industry_posts.map((p) => [p.account_id, p.views]), [["i1", 50]]);
	const { research: shown } = await shownResearch(db.client, CLIENT_PAGE, "Jane");
	assert.deepEqual([shown?.report.ownPosts[0].views, Boolean(shown?.report.postsAt)], [900, true]);
	// The maker, and the client the pipeline is shared with; not the editor, who said nothing about emails.
	assert.deepEqual(told.map((f) => [f.to, f.plan_news, f.plan_1_places, f.plan_1_posts, f.plan_1_views, f.plan_1_change, f.plan_1_best_times]).sort(), [MAKER, VIEWER].map((id) => [`sub-${id}`, "yes", "TikTok", "2", "1,000", "", "9"]));
	// Told again, it asks for nothing and brings the emails up to date once more.
	const before = apify.length;
	assert.equal(await finishReading(db.client, reading, TUESDAY), "done");
	assert.deepEqual([apify.length, told.length], [before, 4]);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 1);
});

test("a run that came to nothing frees its week; accounts that gave nothing are not paid for again in it", async () => {
	await turnOn();
	await startReadings(db.client, MAKER, TUESDAY);
	run = { status: "FAILED", items: [] };
	assert.equal(await finishReading(db.client, String(numbers()[0].reading), TUESDAY), "done");
	assert.equal(numbers().length, 0);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 2);
	run = { status: "SUCCEEDED", items: [{ error: "private" }] };
	await finishReading(db.client, String(numbers()[0].reading), TUESDAY);
	assert.deepEqual([numbers().length, Boolean(numbers()[0].read_at), await planWeeks(db.client, CLIENT_PAGE)], [1, true, []]);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 2);
});

test("a reading whose end was never heard of is asked about before another is paid for", async () => {
	await turnOn();
	await startReadings(db.client, MAKER, TUESDAY);
	// Stopped halfway, it keeps what it had.
	run = { status: "TIMED-OUT", items: [tiktok("jane", 1, 70), ...[40, 41, 42].map((n) => tiktok("jane", n, 9))] };
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(numbers()[0].read_at, undefined, "within the hour Apify may still say so");
	numbers()[0].started_at = ago(1);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.deepEqual([starts, (await planWeeks(db.client, CLIENT_PAGE))[0].views], [1, 70]);
	// One that came to nothing, and one that was cut off as it started, make way for another.
	run = { status: "FAILED", items: [] };
	Object.assign(numbers()[0], { read_at: null, started_at: ago(1) });
	await startReadings(db.client, MAKER, TUESDAY);
	assert.deepEqual([starts, numbers().length, numbers()[0].run_id], [2, 1, "run-2"]);
	Object.assign(numbers()[0], { run_id: null, started_at: ago(1) });
	await startReadings(db.client, MAKER, TUESDAY);
	assert.deepEqual([starts, numbers().length, numbers()[0].run_id], [3, 1, "run-3"]);
});

test("Apify refusing a run leaves the week to the next who asks", async () => {
	await turnOn();
	await assert.rejects(startApifyPosts(KEY, "tiktok", [], 1, "https://site.example", async () => Response.json({ error: { message: "no credit" } }, { status: 402 })), /402/);
	// Apify in trouble is asked again; a run it does not have, or not for this key, came to nothing.
	await assert.rejects(readApifyRun(KEY, "tiktok", "x", async () => new Response("", { status: 500 })), /500/);
	assert.equal(await readApifyRun(KEY, "tiktok", "x", async () => new Response("", { status: 404 })), "failed");
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input instanceof Request ? input.url : input).includes("/runs?") ? Response.json({ error: {} }, { status: 402 }) : real(input, init))) as typeof fetch;
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(numbers().length, 0);
	globalThis.fetch = real;
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 1);
});

test("only the name this site signed is heard, and it is told to come back while the run goes on", async () => {
	const { POST } = await import("../app/api/plan-read/[name]/route");
	assert.equal((await ask(POST, "POST", { name: "a.b" }, null, {})).status, 404);
	assert.equal((await hear()).status, 200, "a reading that is gone has nothing left to say");
	await turnOn();
	await startReadings(db.client, MAKER, TUESDAY);
	run.status = "RUNNING";
	assert.equal((await hear()).status, 409);
	numbers()[0].run_id = null;
	assert.equal((await hear()).status, 409);
});

test("the plan's own people turn it on with their key and a limit, and see what it costs", async () => {
	const { GET, PUT } = await import("../app/api/plan/[planId]/research/weekly/route");
	const at = { planId: "jane-homes" };
	for (const who of [null, VIEWER, OTHER]) assert.equal((await ask(GET, "GET", at, who)).status, 403);
	assert.equal((await ask(PUT, "PUT", at, VIEWER, { usd: 5 })).status, 403);
	for (const usd of ["5", undefined, 0, 1001]) assert.equal((await ask(PUT, "PUT", at, MAKER, { usd })).status, 400, String(usd));
	assert.deepEqual((await ask(PUT, "PUT", at, EDITOR, { usd: 5 })).body.problem, "apify");
	const on = await ask(PUT, "PUT", at, MAKER, { usd: 5 });
	const reads = on.body.reads as Array<{ platform: string; weekday: number; usd: number; readAt: string | null }>;
	assert.deepEqual([on.status, on.body.offered, on.body.usd, on.body.by, on.body.spent, on.body.hasApify, reads.map((r) => [r.platform, r.weekday, r.readAt])], [200, true, 5, "me", 0, true, [["facebook", 1, null], ["tiktok", 2, null]]]);
	assert.equal(monthlyUsd(reads), 2);
	assert.ok(!on.text.includes(MAKER) && !on.text.includes(KEY));
	const { by, hasApify } = await weeklyState(db.client, EDITOR, CLIENT_PAGE);
	assert.deepEqual([by, hasApify], ["other", false]);
	assert.deepEqual([(await ask(PUT, "PUT", at, EDITOR, { usd: null })).body.usd, research().weekly_by], [null, null]);
	// A plan nobody typed anything about can have it too: there is nothing to read yet.
	await switchWeekly(db.client, MAKER, OWN_PAGE, 5);
	assert.equal(db.tables.plan_research.find((r) => r.page_id === OWN_PAGE)?.weekly_by, MAKER);
});

test("a reading by hand is this week's too, and nobody pays for that week again", async () => {
	await turnOn();
	run.items = [tiktok("jane", 1, 900), tiktok("jane", 2, 100)];
	const failed = await runResearchStep(db.client, MAKER, CLIENT_PAGE, "posts", "English");
	assert.deepEqual(failed, ["jane"], "Facebook's gave nothing here");
	assert.ok(apify.length > 0 && apify.every((a) => !a.query.has("webhooks")));
	const [w] = await planWeeks(db.client, CLIENT_PAGE);
	assert.deepEqual([w.platform, w.week, w.posts, w.views], ["tiktok", today().week, 2, 1000]);
	await startReadings(db.client, MAKER, TUESDAY);
	assert.equal(starts, 0);
	assert.equal((await weeklyState(db.client, MAKER, CLIENT_PAGE)).spent, 0);
	// Read again in the same week, it is the newer that counts, and the cost of a weekly one stays counted.
	Object.assign(numbers()[0], { usd: 0.2, started_at: ago(0) });
	run.items = [tiktok("jane", 1, 1500)];
	await runResearchStep(db.client, MAKER, CLIENT_PAGE, "posts", "English");
	assert.deepEqual([(await planWeeks(db.client, CLIENT_PAGE)).map((x) => x.views), (await weeklyState(db.client, MAKER, CLIENT_PAGE)).spent], [[1500], 0.2]);
});

test("a plan nobody said the industry of has its own accounts read, and nobody else's", async () => {
	Object.assign(research(), { industry: null, accounts: [typed("tiktok", "jane")], posts: [], report: null, made_at: null });
	run.items = [tiktok("jane", 1, 900)];
	for (const step of ["posts", "market"] as const) assert.deepEqual(await runResearchStep(db.client, MAKER, CLIENT_PAGE, step, "English"), []);
	assert.deepEqual(apify.flatMap((a) => a.body.profiles ?? []), ["jane"]);
	assert.deepEqual([(await planWeeks(db.client, CLIENT_PAGE)).map((w) => w.views), research().report], [[900], null]);
	// By itself too: at the price of its own accounts.
	numbers().length = 0;
	await turnOn();
	await startReadings(db.client, MAKER, TUESDAY);
	assert.deepEqual([apify.at(-1)?.body.profiles, numbers()[0].usd], [["jane"], 16 * 0.0037 + 0.001]);
});

test("a page loads a plan's weeks when it has the block, up to twelve, and never what they cost or who paid", async () => {
	const { planPage } = await import("../src/screens/shared-plan-server");
	const { createServerEntry } = await import("@tanstack/react-start/server");
	const at = (n: number) => addDays(MONDAY.week, -7 * n);
	db.tables.plan_numbers = [...Array.from({ length: 14 }, (_, n) => ({ page_id: CLIENT_PAGE, platform: "tiktok", week: at(n), started_at: ago(7 * n), read_at: ago(7 * n), accounts: ["Jane"], posts: 1, views: n, likes: null, comments: null, shares: null, best: null, usd: 0.77, paid_by: MAKER, reading: "r", run_id: "run-secret", market: ["i1"] })), { page_id: CLIENT_PAGE, platform: "facebook", week: at(0), started_at: ago(0), read_at: null, accounts: [], posts: null }];
	const page = db.tables.pages.find((p) => p.id === CLIENT_PAGE) as { blocks: unknown[] };
	const open = async () => {
		let found: Awaited<ReturnType<typeof planPage>> = null;
		await createServerEntry({ fetch: async () => { found = await planPage("jane-homes"); return new Response(""); } }).fetch(new Request("https://site.example/plan/jane-homes"));
		assert.ok(found && typeof found === "object");
		return (found as { page: { weeks: PlanWeek[] } }).page.weeks;
	};
	const weeks = await open();
	assert.deepEqual(weeks.map((w) => w.week), Array.from({ length: 12 }, (_, n) => at(n)), "a reading that is under way is none yet");
	assert.deepEqual(Object.keys(weeks[0]).sort(), ["accounts", "best", "comments", "likes", "platform", "posts", "readAt", "shares", "views", "week"]);
	// A page its people laid out themselves shows only what they put on it.
	page.blocks = [{ id: "t", type: "text", props: { title: "Hello", text: "", links: "auto" } }];
	assert.deepEqual(await open(), []);
});
