/**
 * The email about people's plans, as it is copied into BeeHiiv: it names only fields that are filled in, an
 * address is an address and nothing beside it, and a reader's own words cannot change it. And the page it is
 * copied from, which is the site's owner's alone and never says the webhook's token.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fillFields, LABELS, planEmail, previewOf, shownFor } from "../lib/business/plan-email";
import { PLAN_FIELDS, planFields } from "../lib/business/plan-mail";
import { addDays, dayOf, today } from "../lib/business/plan-week";
import { EMAILED_MAX } from "../lib/pages/my-plans";
import { myPlans } from "../lib/pages/my-plans-store";
import { NO_DESIGN } from "../lib/site/design";
import { setSiteSettingsSnapshot, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, MAKER, OWN_PAGE, OWNER, planWorld, useSite, VIEWER, WAITING } from "./helpers/plan-world";

const email = planEmail("Homes & Co <Studio>", null);
const named = (text: string) => [...text.matchAll(/\{\{\s*(\w+)/g)].map((m) => m[1]);

test("each part names the fields of its own plan, and every name is a field there is", () => {
	assert.deepEqual(email.parts.map((p) => p.plan), Array.from({ length: EMAILED_MAX }, (_, i) => i + 1));
	for (const { plan, html } of email.parts) {
		const names = named(html);
		assert.ok(names.length > 15);
		assert.deepEqual(names.filter((n) => !PLAN_FIELDS.includes(n) || !n.startsWith(`plan_${plan}_`)), [], `part ${plan}`);
	}
	assert.deepEqual([named(email.subject), named(email.preview)], [["plan_1_name"], []]);
});

test("a link or picture is a field alone: a fallback inside an address breaks it", () => {
	for (const { plan, html } of email.parts) {
		const addresses = [...html.matchAll(/(?:href|src)="([^"]*)"/g)].map((m) => m[1]);
		assert.ok(addresses.length > 8);
		for (const a of addresses) assert.match(a, new RegExp(`^\\{\\{plan_${plan}_(\\w+_)?(link|picture)\\}\\}$`));
	}
});

test("it is tables and inline styles, which mail apps keep, with every tag closed", () => {
	for (const { html } of email.parts) {
		assert.doesNotMatch(html, /<(style|link|script|div|form|iframe)\b|\bclass=|url\(/);
		for (const tag of ["table", "tr", "td", "a", "p", "h1", "h2", "span", "strong"]) assert.equal(html.match(new RegExp(`<${tag}\\b`, "g"))?.length ?? 0, html.match(new RegExp(`</${tag}>`, "g"))?.length ?? 0, tag);
		// A colour that is not there leaves an empty style.
		assert.doesNotMatch(html, /undefined|null|color:;|bgcolor=""/);
	}
	// BeeHiiv styles paragraphs, headings and links in paragraphs its own way, and drops aria-hidden: each says all of it here, and every link has a name.
	for (const { html } of email.parts) {
		for (const [, style] of html.matchAll(/<(?:p|h1|h2) style="([^"]*)"/g)) assert.match(style, /^padding:0;font-family:inherit;font-size:\d+px;line-height:\d+px;color:#\w+;margin:/);
		assert.equal(html.match(/<(p|h1|h2)\b/g)?.length, html.match(/<(p|h1|h2) style="padding:0;/g)?.length);
		assert.doesNotMatch(html, /<p\b[^>]*>(?:(?!<\/p>).)*<a\b/s);
		for (const [picture] of html.matchAll(/<img[^>]*>/g)) assert.match(picture, /alt="\{\{plan_\d_video_\d\}\}"/);
		for (const [link, words] of html.matchAll(/<a\b[^>]*>(.*?)<\/a>/gs)) assert.ok(/ title="[^"]+"/.test(link) || /^[^{<]+$/.test(words), link);
		assert.doesNotMatch(html, /aria-hidden|tabindex/);
	}
	// One heading of the whole email, in its first part, with the site's name made safe.
	assert.deepEqual(email.parts.map((p) => p.html.includes("<h1")), [true, false, false, false, false]);
	assert.ok(email.parts[0].html.includes("Homes &amp; Co &lt;Studio&gt;: new on your plans"));
	// The site's own colours, and text on them that can be read.
	const own = planEmail("Site", { ...NO_DESIGN, colors: { ...NO_DESIGN.colors, accent: "#ffe600" } }).parts[1].html;
	assert.ok(own.includes('bgcolor="#ffe600"') && !email.parts[1].html.includes("#ffe600"));
	assert.doesNotMatch(own, /background-color:#ffe600"><a [^>]*color:#ffffff/);
});

test("a reader's values take the place of the fields, made safe, and a field without one leaves its fallback", () => {
	assert.equal(fillFields("<b>{{ plan_1_name | Your plan }}</b> {{plan_1_idea}}.", { plan_1_name: 'A <i>"B"</i> & C' }), "<b>A &lt;i&gt;&quot;B&quot;&lt;/i&gt; &amp; C</b> .");
	assert.equal(fillFields(email.subject, { plan_1_name: "Tom & Ann" }, false), "Tom & Ann: what is new today");
	assert.equal(fillFields(email.subject, {}, false), "Your plan: what is new today");
	const [two, none] = [previewOf(email, { plan_count: "2", plan_1_name: "First", plan_2_name: "Second" }), previewOf(email, { plan_count: "0" })];
	assert.ok(two.includes("First") && two.includes("Second") && !two.includes("{{"));
	assert.equal(two.match(/>Open the plan</g)?.length, 2);
	assert.ok(none.includes("{{plan_1_name}}") && !none.includes("{{plan_2_name}}"), "someone without a plan sees it as it is pasted");
});

test("a part with nothing to say leaves no words, not even what stands over it", () => {
	const words = (values: Record<string, string>) => previewOf(email, { plan_count: "1", ...values }).replace(/<title>.*?<\/title>/, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
	const band = "Homes &amp; Co &lt;Studio&gt;: new on your plans You choose them under Research → Email updates.";
	assert.equal(words({ plan_1_name: "First" }), `${band} First Open the plan`);
	assert.equal(words({ plan_1_name: "First", plan_1_idea_label: "To film next", plan_1_idea: "The kitchen" }), `${band} First To film next The kitchen Open the plan`);
	// Every part has its label, and there is a field for each.
	for (const key of Object.keys(LABELS)) assert.ok(email.parts[1].html.includes(`{{plan_2_${key}_label}}`) && PLAN_FIELDS.includes(`plan_2_${key}_label`), key);
});

test("a part is shown to readers who have that many plans", () => {
	assert.deepEqual([shownFor(1), shownFor(4), shownFor(5)], [["1", "2", "3", "4", "5"], ["4", "5"], ["5"]]);
});

let db: FakeTables;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	restore = useSite(() => db);
	Object.assign(process.env, { BEEHIIV_API_KEY: "a-key", BEEHIIV_WEBHOOK_TOKEN: "a-secret-token" });
});
afterEach(() => restore());

test("whatever other people wrote, it arrives in the email as words and working addresses", async () => {
	db.tables.pipeline_queue.find((v) => v.id === WAITING)!.clip_title = '<img src=x onerror="alert(1)"> {{email}}';
	Object.assign(db.tables.pages.find((p) => p.id === CLIENT_PAGE)?.data as object, { title: 'Jane "J" </td>' });
	const post = (url: string) => ({ ideas: [], marketPosts: [{ platform: "instagram", account: "a", url, text: "<script>", postedAt: "", views: 1, times: null }] });
	db.tables.plan_research = [{ page_id: CLIENT_PAGE, website: "https://homes.com", accounts: [], goals: [], made_at: "2026-12-28T00:00:00Z", report: post('javascript:alert("x")') }];
	db.tables.users.find((u) => u.id === MAKER)!.email_plans = [CLIENT_PAGE];
	const told = async () => Object.fromEntries((await planFields(db.client, await myPlans(db.client, MAKER), dayOf(today().week))).map((f) => [f.name, f.value]));
	const f = await told();
	assert.deepEqual([f.plan_1_name, f.plan_1_video_2, f.plan_1_post], ["Jane 'J' ‹/td›", "‹img src=x onerror='alert(1)'› ((email))", "a: ‹script›"]);
	assert.equal(f.plan_1_post_link, "https://site.example/plan/jane-homes", "an address that is none is the plan's own");
	for (const url of ['https://x.example/"onclick="y', "https://x.example/a b", "https://x.example/{{email}}", ""]) {
		db.tables.plan_research[0].report = post(url);
		assert.equal((await told()).plan_1_post_link, "https://site.example/plan/jane-homes", url);
	}
	db.tables.plan_research[0].report = post("https://x.example/p?a=1&b=2");
	assert.equal((await told()).plan_1_post_link, "https://x.example/p?a=1&b=2");
});

test("only the site's owner sees the page the email is copied from, with their own plans on the day they ask for", async () => {
	const { GET } = await import("../app/api/site/plan-emails/route");
	assert.deepEqual([(await ask(GET, "GET", {}, null)).status, (await ask(GET, "GET", {}, MAKER)).status, (await ask(GET, "GET", {}, VIEWER)).status], [401, 403, 403]);
	db.tables.pages.find((p) => p.id === OWN_PAGE)!.created_by = OWNER;
	const week = today().week;
	const numbers = (platform: string, views: number, at = week) => ({ page_id: OWN_PAGE, platform, week: at, read_at: `${at}T12:00:00Z`, accounts: ["me"], posts: 1, views, likes: null, comments: null, shares: null, best: null });
	db.tables.plan_numbers = ["facebook", "tiktok"].flatMap((p, i) => [numbers(p, 100 + i), numbers(p, 50, addDays(week, -7))]);
	const on = async (day: string) => {
		const { status, body, text, headers } = await ask(GET, "GET", {}, OWNER, undefined, { query: `?day=${day}` });
		assert.equal(status, 200);
		assert.ok(!text.includes("a-secret-token") && !text.includes("a-key"), "the token and the key stay on the site");
		assert.equal(headers.get("cache-control"), "no-store");
		return body as unknown as import("../app/api/site/plan-emails/route").PlanEmailSetup;
	};
	const monday = await on("1");
	assert.deepEqual([monday.on, monday.key, monday.token, monday.webhook, monday.plans, monday.fields.plan_1_name, monday.fields.plan_1_places], [false, true, true, "https://site.example/api/beehiiv/webhook", 1, "own-plan", "Facebook"]);
	assert.equal(monday.email.parts.length, EMAILED_MAX);
	assert.deepEqual(Object.keys(monday.fields), [...PLAN_FIELDS]);
	// A weekday that is still to come is last week's, and one that is none of them is Monday.
	const tuesday = await on("2");
	assert.deepEqual([tuesday.fields.plan_1_places, tuesday.fields.plan_1_views], today().date >= addDays(week, 1) ? ["TikTok", "101"] : ["TikTok", "50"]);
	for (const day of ["0", "6", "x", ""]) assert.equal((await on(day)).fields.plan_1_places, "Facebook", day);
	delete process.env.BEEHIIV_WEBHOOK_TOKEN;
	assert.equal(monday.publication, false, "no site writes to a publication it did not name");
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, planUpdates: true, newsletter: { beehiivPublicationId: "pub_0001" } });
	const changed = await on("1");
	assert.deepEqual([changed.token, changed.on, changed.publication], [false, true, true]);
});
