/**
 * What a person's email updates hold of their plans: the plans they chose, in their order, what is new on the
 * day, every field each time so an old one is cleared, only on the list of someone who said yes to the
 * newsletter; and the step of BeeHiiv's automation that asks for it before an email goes out.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { announcePlans, PLAN_FIELDS, planFields } from "../lib/business/plan-mail";
import { addDays, dayOf, today } from "../lib/business/plan-week";
import type { MarketingEvent, MarketingProvider } from "../lib/marketing/types";
import { EMAILED_MAX, emailedOf } from "../lib/pages/my-plans";
import { chooseEmailed, myPlans } from "../lib/pages/my-plans-store";
import { signPicture } from "../lib/pages/plan-passes";
import { setSiteSettingsSnapshot, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OPEN_PAGE, OTHER, OTHERS_PAGE, OWN_PAGE, planWorld, SCHEDULED, SECOND_PIPELINE, useSite, VIEWER, WAITING } from "./helpers/plan-world";

let db: FakeTables;
let restore: () => void;
let beehiiv: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
beforeEach(() => {
	db = planWorld();
	beehiiv = [];
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	restore = useSite(
		() => db,
		async (request) => {
			const url = new URL(request.url);
			assert.equal(url.origin, "https://api.beehiiv.com");
			beehiiv.push({ method: request.method, path: url.pathname, body: request.method === "GET" ? {} : ((await request.json()) as Record<string, unknown>) });
			return Response.json({ data: { id: "sub_1", email: "maker@site.example", status: "active" } });
		},
	);
	Object.assign(process.env, { BEEHIIV_API_KEY: "key", BEEHIIV_PUBLICATION_ID: "pub_1", BEEHIIV_WEBHOOK_TOKEN: "token", MARKETING_PROVIDERS: "beehiiv" });
	db.tables.marketing_subscriptions = [{ user_id: MAKER, provider: "beehiiv", external_id: "sub_1", status: "active", status_at: null }];
	db.tables.marketing_events = [];
	db.tables.plan_research = [
		{
			page_id: CLIENT_PAGE,
			website: "https://homes.com",
			accounts: [],
			goals: [],
			made_at: "2026-12-28T00:00:00Z",
			report: { ideas: [{ opening: "What $900k buys\nhere", style: "", format: "", platform: "", why: "", sourceUrl: "" }], marketPosts: [{ platform: "instagram", account: "nychomes", url: "https://www.instagram.com/p/9", text: "x".repeat(400), postedAt: "", views: 1234567, times: 9.26 }] },
		},
	];
});
afterEach(() => restore());

const [MONDAY, TUESDAY, WEDNESDAY, THURSDAY, FRIDAY, SATURDAY] = [0, 1, 2, 3, 4, 5].map((n) => dayOf(addDays(today().week, n)));
const told = async (who: string, day = MONDAY) => Object.fromEntries((await planFields(db.client, await myPlans(db.client, who), day)).map((f) => [f.name, f.value]));
const until = async (done: () => boolean) => {
	for (let i = 0; i < 200 && !done(); i++) await new Promise((next) => setTimeout(next, 5));
};

test("until someone chooses, their emails are about the plan they had first", async () => {
	const mine = await myPlans(db.client, MAKER);
	assert.deepEqual([mine.plans.map((p) => p.id), mine.emailed, mine.newsletter, mine.pipelines.map((p) => p.id)], [["jane-homes", "own-plan"], [OWN_PAGE], true, [SECOND_PIPELINE]]);
	// Whoever the pipeline is shared with has its plan too: a client who may only look, to read and to approve.
	const [editor, viewer, other] = await Promise.all([EDITOR, VIEWER, OTHER].map((who) => myPlans(db.client, who)));
	assert.deepEqual([editor.emailed, viewer.emailed, other.emailed], [[CLIENT_PAGE], [CLIENT_PAGE], [OTHERS_PAGE]]);
	assert.deepEqual([mine, editor, viewer].map((m) => m.plans[0]).map((p) => [p.edit, p.approve, p.weekly]), [[true, true, false], [true, true, false], [false, true, false]]);
	assert.deepEqual([editor.pipelines, viewer.pipelines], [[], []]);
	assert.deepEqual(emailedOf([], []), []);
	// One of their own comes before an older one that is only shared with them.
	assert.deepEqual(emailedOf([], [{ pageId: "shared", createdAt: "2026-01-01", edit: false }, { pageId: "own", createdAt: "2026-02-01", edit: true }]), ["own"]);
});

test("they choose up to five of their own plans, in their order", async () => {
	const { emailed } = await chooseEmailed(db.client, MAKER, [CLIENT_PAGE, OTHERS_PAGE, OPEN_PAGE, OWN_PAGE, CLIENT_PAGE, 7]);
	assert.deepEqual([emailed, db.tables.users.find((u) => u.id === MAKER)?.email_plans], [[CLIENT_PAGE, OWN_PAGE], [CLIENT_PAGE, OWN_PAGE]]);
	const many = Array.from({ length: 9 }, (_, i) => ({ pageId: `p${i}`, createdAt: "", edit: true }));
	assert.equal(emailedOf(many.map((p) => p.pageId), many).length, EMAILED_MAX);
	// One that is gone since makes room, and with none left it is the first again.
	db.tables.pages = db.tables.pages.filter((p) => p.id !== CLIENT_PAGE);
	assert.deepEqual((await myPlans(db.client, MAKER)).emailed, [OWN_PAGE]);
	assert.deepEqual((await chooseEmailed(db.client, MAKER, [])).emailed, [OWN_PAGE]);
});

test("the fields tell of each plan, and every field is there each time", async () => {
	await chooseEmailed(db.client, MAKER, [CLIENT_PAGE, OWN_PAGE]);
	const fields = await planFields(db.client, await myPlans(db.client, MAKER), MONDAY);
	assert.deepEqual(fields.map((f) => f.name), [...PLAN_FIELDS]);
	assert.equal(new Set(PLAN_FIELDS).size, PLAN_FIELDS.length);
	for (const { name, value } of fields) assert.ok(typeof value === "string" && value.length <= 500 && !value.includes("\n"), name);
	const f = await told(MAKER);
	assert.deepEqual([f.plan_count, f.plan_1_name, f.plan_1_website, f.plan_1_link, f.plan_1_idea], ["2", "Jane Homes", "https://homes.com", "https://site.example/plan/jane-homes", "What $900k buys here"]);
	assert.deepEqual([f.plan_1_post_link, f.plan_1_post_views, f.plan_1_post_times, f.plan_1_post.length], ["https://www.instagram.com/p/9", "1,234,567", "9.3", 200]);
	assert.deepEqual([f.plan_2_name, f.plan_2_website, f.plan_2_waiting, f.plan_2_video_1], ["own-plan", "", "0", ""]);
	assert.ok(PLAN_FIELDS.filter((name) => /^plan_[345]_/.test(name)).every((name) => f[name] === ""));
	// What stands over a part is there when the part is, and only then.
	assert.deepEqual([f.plan_1_idea_label, f.plan_1_post_label, f.plan_1_week_label, f.plan_1_week, f.plan_1_best_label], ["To film next", "Doing well in your market", "", "", ""]);
	assert.deepEqual(["week", "best", "waiting", "idea", "post"].map((key) => f[`plan_2_${key}_label`]), ["", "", "", "", ""]);
	// A plan that is there has an address in every link and picture, whatever it has to tell: an empty one breaks the email.
	for (const name of PLAN_FIELDS.filter((n) => /^plan_[12]_.*(link|picture)$/.test(n))) assert.match(f[name], /^https:\/\//, name);
	assert.deepEqual([f.plan_2_post_link, f.plan_2_best_link, f.plan_2_video_3_link, f.plan_2_video_3_picture], ["https://site.example/plan/own-plan", "https://site.example/plan/own-plan", "https://site.example/plan/own-plan", "https://site.example/landing/email-none.png"]);
});

const numbers = (platform: string, week: string, views: number, over = {}) => ({ page_id: CLIENT_PAGE, platform, week, read_at: `${week}T12:00:00Z`, accounts: ["jane"], posts: 3, views, likes: 9, comments: 1, shares: null, best: { accountId: "", account: "jane", platform, url: `https://www.${platform}.com/best`, text: "Tour", postedAt: null, views, likes: 9, comments: 1, shares: null, times: 4.25, sourceUrl: "" }, ...over });

test("each day has its own network, post and idea, and says whether there is anything new to send", async () => {
	await chooseEmailed(db.client, MAKER, [CLIENT_PAGE]);
	const report = db.tables.plan_research[0].report as { ideas: unknown[]; marketPosts: Array<Record<string, unknown>> };
	report.marketPosts.push({ ...report.marketPosts[0], platform: "tiktok", account: "onTikTok", url: "https://www.tiktok.com/@a/video/1" });
	report.ideas = ["One", "Two", "Three"].map((opening) => ({ opening, style: "", format: "", platform: opening === "Three" ? "tiktok" : "", why: "", sourceUrl: "" }));
	db.tables.plan_numbers = [numbers("facebook", addDays(MONDAY.week, -7), 1000), numbers("facebook", MONDAY.week, 1350), numbers("tiktok", MONDAY.week, 40000)];
	const shown = async (day: typeof MONDAY) => {
		const f = await told(MAKER, day);
		return [f.plan_1_places, f.plan_1_posts, f.plan_1_views, f.plan_1_change, f.plan_1_best_link];
	};
	assert.deepEqual(await shown(MONDAY), ["Facebook", "3", "1,350", "+35%", "https://www.facebook.com/best"]);
	assert.deepEqual(await shown(TUESDAY), ["TikTok", "3", "40,000", "", "https://www.tiktok.com/best"]);
	assert.deepEqual((await shown(FRIDAY)).slice(0, 4), ["Facebook, TikTok", "6", "41,350", "+35%"]);
	const week = async (day: typeof MONDAY) => {
		const f = await told(MAKER, day);
		return [f.plan_1_week_label, f.plan_1_week, f.plan_1_best_label];
	};
	assert.deepEqual(await week(MONDAY), ["Last 7 days: Facebook", "3 posts, 1,350 views, +35% from the week before", "Best post"]);
	assert.deepEqual(await week(TUESDAY), ["Last 7 days: TikTok", "3 posts, 40,000 views", "Best post"]);
	assert.deepEqual((await week(FRIDAY)).slice(0, 2), ["Last 7 days: Facebook, TikTok", "6 posts, 41,350 views, +35% from the week before"]);
	const kept = db.tables.plan_numbers;
	db.tables.plan_numbers = [numbers("facebook", MONDAY.week, 1, { posts: 1 })];
	assert.equal((await week(MONDAY))[1], "1 post, 1 view");
	db.tables.plan_numbers = [numbers("facebook", MONDAY.week, 0, { posts: 0, views: null, best: null })];
	assert.deepEqual(await week(MONDAY), ["Last 7 days: Facebook", "0 posts", ""]);
	db.tables.plan_numbers = kept;
	const [monday, tuesday, wednesday] = [await told(MAKER, MONDAY), await told(MAKER, TUESDAY), await told(MAKER, WEDNESDAY)];
	assert.deepEqual([tuesday.plan_1_idea, tuesday.plan_1_post_link, monday.plan_1_post_link, monday.plan_1_best, monday.plan_1_best_times], ["Three", "https://www.tiktok.com/@a/video/1", "https://www.instagram.com/p/9", "jane: Tour", "4.3"]);
	assert.notEqual(monday.plan_1_idea, wednesday.plan_1_idea);

	// Videos wait: every day has news. Once they are answered, only a day with numbers of its own does, and the last of the week.
	assert.equal((await told(MAKER, SATURDAY)).plan_news, "yes");
	db.tables.pipeline_queue = [];
	Object.assign(db.tables.pipeline_configs[0], { generation_settings: {} });
	const news = async () => (await Promise.all([MONDAY, TUESDAY, THURSDAY, FRIDAY, SATURDAY].map((day) => told(MAKER, day)))).map((f) => f.plan_news);
	assert.deepEqual(await news(), ["yes", "yes", "", "yes", ""]);
	db.tables.plan_numbers = [];
	assert.deepEqual(await news(), ["", "", "", "yes", ""]);
	Object.assign(db.tables.plan_research[0], { report: null, made_at: null });
	assert.deepEqual(await news(), ["", "", "", "", ""]);
});

test("an approved idea is told before the others, and one turned down never", async () => {
	await chooseEmailed(db.client, MAKER, [CLIENT_PAGE]);
	const post = (title: string, post_status: string) => ({ id: title, page_id: CLIENT_PAGE, page_key: "jane-homes", entry_type: "content", parent_id: null, position: 0, created_at: "2026-12-28T00:00:00Z", block: { is_post: true, title, body: "", post_status } });
	db.tables.page_entries = [post("Turned down", "rejected"), post("Good one", "approved")];
	const ideas = async () => new Set(await Promise.all([MONDAY, TUESDAY, THURSDAY, FRIDAY].map(async (day) => (await told(MAKER, day)).plan_1_idea)));
	assert.deepEqual([...(await ideas())], ["Good one"]);
	db.tables.page_entries = [post("Turned down", "rejected"), post("What $900k buys\nhere", "rejected")];
	assert.deepEqual([...(await ideas())], [""]);
});

test("its videos wait in the email until someone answers, each with a picture and a link that answers nothing by itself", async () => {
	await chooseEmailed(db.client, MAKER, [CLIENT_PAGE]);
	const f = await told(MAKER);
	assert.deepEqual([f.plan_1_waiting, f.plan_1_video_1, f.plan_1_video_2, f.plan_1_video_3, f.plan_1_video_3_picture], ["3", "Three things buyers miss", "Tour of the kitchen", "", "https://site.example/landing/email-none.png"]);
	assert.equal(f.plan_1_waiting_label, "Waiting for your approval: 3");
	assert.equal(f.plan_1_video_2_link, `https://site.example/plan/jane-homes#video-${WAITING}`);
	assert.match(f.plan_1_video_2_picture, /^https:\/\/site\.example\/api\/plan-picture\/[\w-]+\.[\w-]+$/);
	const { POST } = await import("../app/api/plan/[planId]/items/route");
	await ask(POST, "POST", { planId: "jane-homes" }, null, { key: `video:${SCHEDULED}`, status: "approved" });
	const after = await told(MAKER);
	assert.deepEqual([after.plan_1_waiting, after.plan_1_video_1, after.plan_1_video_2, after.plan_1_video_2_link], ["2", "Tour of the kitchen", "", "https://site.example/plan/jane-homes"]);
	// Where only the owner approves, nobody else is asked to.
	assert.equal((await told(VIEWER)).plan_1_waiting, "2");
	Object.assign(db.tables.pages.find((p) => p.id === CLIENT_PAGE)?.data as object, { approvers: "owner" });
	const [client, owner] = [await told(VIEWER), await told(MAKER)];
	assert.deepEqual([client.plan_1_waiting, client.plan_1_video_1, client.plan_news, owner.plan_1_waiting], ["0", "", "", "2"]);
});

test("a picture opens for a mail app that has its name, and is the site's own where the video has none", async () => {
	const { GET } = await import("../app/api/plan-picture/[name]/route");
	const picture = async (name: string) => {
		const res = await ask(GET, "GET", { name }, null);
		return [res.status, res.headers.get("location")];
	};
	assert.deepEqual(await picture(signPicture(WAITING)), [302, "https://files.example/look.png"]);
	const none = [302, "/landing/email-video.png"];
	for (const name of [WAITING, "x.y", `${signPicture(WAITING)}x`, signPicture("00000000-0000-4000-8000-0000000000ff")]) assert.deepEqual(await picture(name), none, name);
	db.tables.shotstack_templates[0].thumbnail_url = null;
	assert.deepEqual(await picture(signPicture(WAITING)), none);
	// A post that is a picture is its own.
	Object.assign(db.tables.pipeline_queue[0], { trimmed_video_url: null, source_video_url: "https://files.example/post.jpg", social_meta: { post_kind: "image" } });
	const { postKindOf } = await import("../lib/posting/post-kind");
	if (postKindOf(db.tables.pipeline_queue[0]) === "image") assert.deepEqual(await picture(signPicture(WAITING)), [302, "https://files.example/post.jpg"]);
});

test("nothing is told of anyone who did not say yes to the newsletter", async () => {
	const events: MarketingEvent[] = [];
	const provider = { id: "test", label: "Test", configured: () => true, recordsSignUps: false, handle: async (_: unknown, event: MarketingEvent) => (events.push(event), null) } as MarketingProvider;
	for (const who of [VIEWER, EDITOR, OTHER]) await announcePlans(db.client, who, MONDAY, [provider]);
	assert.equal(events.length, 0);
	await announcePlans(db.client, MAKER, MONDAY, [provider]);
	assert.deepEqual(events.map((e) => [e.type, e.type === "plans" && e.newsletter, e.type === "plans" && e.fields.length]), [["plans", true, PLAN_FIELDS.length]]);
	const { beehiivMarketingProvider } = await import("../integrations/beehiiv/provider");
	const contact = { userId: MAKER, email: "maker@site.example", name: null };
	await beehiivMarketingProvider.handle(contact, { type: "plans", fields: [{ name: "plan_count", value: "1" }], newsletter: false }, { supabase: db.client, stored: null });
	assert.equal(beehiiv.length, 0);
});

test("a new order reaches the newsletter's list, and only their own plans can be put in it", async () => {
	const { PUT } = await import("../app/api/plans/route");
	const { createServerEntry } = await import("@tanstack/react-start/server");
	const put = (viewer: string | null, emailed: unknown) => {
		let status = 0;
		return createServerEntry({ fetch: async () => { const res = await ask(PUT, "PUT", {}, viewer, { emailed }); status = res.status; return Response.json({ status, body: res.body }); } }).fetch(cookieOf(viewer));
	};
	const cookieOf = (viewer: string | null) => new Request("https://site.example/api/plans", { headers: viewer ? { cookie: cookies(viewer) } : {} });
	const { SESSION_COOKIE, signSessionCookie } = await import("../lib/ghl/sso");
	const cookies = (viewer: string) => `${SESSION_COOKIE}=${signSessionCookie(viewer)}`;
	assert.equal(((await (await put(null, [])).json()) as { status: number }).status, 401);
	assert.equal(((await (await put(MAKER, "no")).json()) as { status: number }).status, 400);
	const chosen = (await (await put(MAKER, [CLIENT_PAGE, OTHERS_PAGE])).json()) as { status: number; body: { emailed: string[] } };
	assert.deepEqual([chosen.status, chosen.body.emailed], [200, [CLIENT_PAGE]]);
	await until(() => beehiiv.length > 0);
	const { method, path, body } = beehiiv[0];
	assert.deepEqual([method, path, (body.custom_fields as unknown[]).length], ["PUT", "/v2/publications/pub_1/subscriptions/sub_1", PLAN_FIELDS.length]);
	assert.ok((body.custom_fields as Array<{ name: string; value: string }>).some((f) => f.name === "plan_1_name" && f.value === "Jane Homes"));
});

test("BeeHiiv's automation asks for a subscriber's fields before it sends, with the site's token", async () => {
	const { POST } = await import("../integrations/beehiiv/routes/webhook");
	const step = (query: string, body: unknown) => ask(POST, "POST", {}, null, body, { query });
	assert.equal((await step("?token=wrong&refresh=plans", { email: "maker@site.example" })).status, 403);
	assert.equal(beehiiv.length, 0);
	for (const body of [{ email: "Maker@site.example" }, { data: { email: "maker@site.example" } }, { subscriber: { email: "maker@site.example" } }, { subscription: { email: "maker@site.example" } }]) {
		beehiiv = [];
		assert.deepEqual((await step("?token=token&refresh=plans", body)).body, { ok: true });
		await until(() => beehiiv.length > 0);
		assert.deepEqual(beehiiv.map((b) => b.method), ["PUT"], JSON.stringify(body));
	}
	beehiiv = [];
	assert.deepEqual((await step("?token=token&refresh=plans", { id: "no address" })).body, { ok: false });
	assert.deepEqual((await step("?token=token&refresh=plans", { email: "nobody@else.example" })).body, { ok: true });
	await new Promise((done) => setTimeout(done, 60));
	assert.deepEqual([beehiiv.length, db.tables.marketing_events.length], [0, 0]);
});
