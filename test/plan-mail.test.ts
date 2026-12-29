/**
 * What a person's email updates hold of their plans: the plans they chose, in their order, every field each
 * time so an old one is cleared, only on the list of someone who said yes to the newsletter; and the step of
 * BeeHiiv's automation that asks for it before an email goes out.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { announcePlans, PLAN_FIELDS, planFields } from "../lib/business/plan-mail";
import type { MarketingEvent, MarketingProvider } from "../lib/marketing/types";
import { EMAILED_MAX, emailedOf } from "../lib/pages/my-plans";
import { chooseEmailed, myPlans } from "../lib/pages/my-plans-store";
import { signPicture } from "../lib/pages/plan-passes";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OPEN_PAGE, OTHER, OTHERS_PAGE, OWN_PAGE, planWorld, SCHEDULED, SECOND_PIPELINE, useSite, VIEWER, WAITING } from "./helpers/plan-world";

let db: FakeTables;
let restore: () => void;
let beehiiv: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
beforeEach(() => {
	db = planWorld();
	beehiiv = [];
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

const told = async (who: string) => Object.fromEntries((await planFields(db.client, await myPlans(db.client, who))).map((f) => [f.name, f.value]));
const until = async (done: () => boolean) => {
	for (let i = 0; i < 200 && !done(); i++) await new Promise((next) => setTimeout(next, 5));
};

test("until someone chooses, their emails are about the plan they had first", async () => {
	const mine = await myPlans(db.client, MAKER);
	assert.deepEqual([mine.plans.map((p) => p.id), mine.emailed, mine.newsletter, mine.pipelines.map((p) => p.id)], [["jane-homes", "own-plan"], [OWN_PAGE], true, [SECOND_PIPELINE]]);
	// Who may edit a pipeline has its plan too; who may only look has none.
	assert.deepEqual([(await myPlans(db.client, EDITOR)).emailed, (await myPlans(db.client, VIEWER)).plans, (await myPlans(db.client, OTHER)).emailed], [[CLIENT_PAGE], [], [OTHERS_PAGE]]);
	assert.deepEqual(emailedOf([], []), []);
});

test("they choose up to five of their own plans, in their order", async () => {
	const { emailed } = await chooseEmailed(db.client, MAKER, [CLIENT_PAGE, OTHERS_PAGE, OPEN_PAGE, OWN_PAGE, CLIENT_PAGE, 7]);
	assert.deepEqual([emailed, db.tables.users.find((u) => u.id === MAKER)?.email_plans], [[CLIENT_PAGE, OWN_PAGE], [CLIENT_PAGE, OWN_PAGE]]);
	const many = Array.from({ length: 9 }, (_, i) => ({ pageId: `p${i}`, createdAt: "" }));
	assert.equal(emailedOf(many.map((p) => p.pageId), many).length, EMAILED_MAX);
	// One that is gone since makes room, and with none left it is the first again.
	db.tables.pages = db.tables.pages.filter((p) => p.id !== CLIENT_PAGE);
	assert.deepEqual((await myPlans(db.client, MAKER)).emailed, [OWN_PAGE]);
	assert.deepEqual((await chooseEmailed(db.client, MAKER, [])).emailed, [OWN_PAGE]);
});

test("the fields tell of each plan, and every field is there each time", async () => {
	await chooseEmailed(db.client, MAKER, [CLIENT_PAGE, OWN_PAGE]);
	const fields = await planFields(db.client, await myPlans(db.client, MAKER));
	assert.deepEqual(fields.map((f) => f.name), [...PLAN_FIELDS]);
	assert.equal(new Set(PLAN_FIELDS).size, PLAN_FIELDS.length);
	for (const { name, value } of fields) assert.ok(typeof value === "string" && value.length <= 500 && !value.includes("\n"), name);
	const f = await told(MAKER);
	assert.deepEqual([f.plan_count, f.plan_1_name, f.plan_1_website, f.plan_1_link, f.plan_1_idea], ["2", "Jane Homes", "https://homes.com", "https://site.example/plan/jane-homes", "What $900k buys here"]);
	assert.deepEqual([f.plan_1_post_link, f.plan_1_post_views, f.plan_1_post_times, f.plan_1_post.length], ["https://www.instagram.com/p/9", "1,234,567", "9.3", 200]);
	assert.deepEqual([f.plan_2_name, f.plan_2_website, f.plan_2_waiting, f.plan_2_video_1], ["own-plan", "", "0", ""]);
	assert.ok(PLAN_FIELDS.filter((name) => /^plan_[345]_/.test(name)).every((name) => f[name] === ""));
});

test("its videos wait in the email until someone answers, each with a picture and a link that answers nothing by itself", async () => {
	await chooseEmailed(db.client, MAKER, [CLIENT_PAGE]);
	const f = await told(MAKER);
	assert.deepEqual([f.plan_1_waiting, f.plan_1_video_1, f.plan_1_video_2, f.plan_1_video_3, f.plan_1_video_3_picture], ["3", "Three things buyers miss", "Tour of the kitchen", "", ""]);
	assert.equal(f.plan_1_video_2_link, `https://site.example/plan/jane-homes#video-${WAITING}`);
	assert.match(f.plan_1_video_2_picture, /^https:\/\/site\.example\/api\/plan-picture\/[\w-]+\.[\w-]+$/);
	const { POST } = await import("../app/api/plan/[planId]/items/route");
	await ask(POST, "POST", { planId: "jane-homes" }, null, { key: `video:${SCHEDULED}`, status: "approved" });
	const after = await told(MAKER);
	assert.deepEqual([after.plan_1_waiting, after.plan_1_video_1, after.plan_1_video_2, after.plan_1_video_2_link], ["2", "Tour of the kitchen", "", ""]);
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
	for (const who of [VIEWER, EDITOR, OTHER]) await announcePlans(db.client, who, [provider]);
	assert.equal(events.length, 0);
	await announcePlans(db.client, MAKER, [provider]);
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
