/**
 * Campaigns that pay for clips: what is read of a campaign's public page, which of them are offered to an
 * industry and for how long, and what the site's owner sees and takes off.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GET, PATCH } from "../app/api/site/campaigns/route";
import { campaignPages, readCampaignPage } from "../integrations/content-rewards";
import type { Asker } from "../lib/business/answers";
import { campaignLine, campaignsDue, campaignsFor, campaignsOf, fitCampaigns } from "../lib/business/campaigns";
import { type CampaignRow, campaignSite, takesClips } from "../lib/business/clip-campaign";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { ask as call, MAKER, OWNER, planWorld, useSite } from "./helpers/plan-world";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const PAGE = `https://contentrewards.com/c/campaigns/${id(1)}`;
const LONG = `Show the tools at work – no tricks: "before", then after. ${"More about it. ".repeat(3)}`;
/** What the page's script is given of a campaign, in two pieces, with a long text of its own before it. */
function page(campaign: Record<string, unknown>, about = LONG): string {
	const bytes = new TextEncoder().encode(about).length.toString(16);
	const data = `1:["x"]\nad:T${bytes},${about}2:{"state":{"data":{"other":1}}}\n3:[{"data":{"id":"${id(9)}","name":"Another one"}},{"state":{"data":${JSON.stringify(campaign)},"status":"success"}}]`;
	const at = Math.floor(data.length / 2);
	return `<html><script>self.__next_f.push([0])</script>${[data.slice(0, at), data.slice(at)].map((piece) => `<script>self.__next_f.push([1,${JSON.stringify(piece)}])</script>`).join("")}</html>`;
}
const CAMPAIGN = { id: id(1), name: "$$5 for a good clip", description: "$ad", organizationName: "Sample  Tools", bannerUrl: "https://crusercontent.com/pictures/a.jpg", contentTypes: ["clipping"], platforms: ["instagram", "tiktok", "somewhere"], categories: [{ id: "business", name: "Business" }, null], payoutType: "cpm", cpmMinRateCents: 50, cpmMaxRateCents: 150, budgetCents: 100_000, metrics: { budgetSpentCents: 25_050 }, requiresApplication: false, status: "active", endDate: null };

test("a campaign is read from its public page, with a long text that is kept apart and a title that starts with a dollar", () => {
	const row = readCampaignPage(page(CAMPAIGN), PAGE, "2026-12-31T00:00:00Z") as CampaignRow;
	assert.deepEqual(row, {
		url: PAGE,
		title: "$5 for a good clip",
		brand: "Sample Tools",
		about: LONG.trim(),
		image_url: "https://crusercontent.com/cdn-cgi/image/width=640,quality=75,format=auto,onerror=redirect/pictures/a.jpg",
		kinds: ["clipping"],
		platforms: ["instagram", "tiktok"],
		topics: ["Business"],
		pay_model: "views",
		pay_min: 0.5,
		pay_max: 1.5,
		budget: 1000,
		budget_left: 749.5,
		currency: "USD",
		apply: false,
		open: true,
		ends_on: null,
		read_at: "2026-12-31T00:00:00Z",
	});
	const read = (more: Record<string, unknown>) => readCampaignPage(page({ ...CAMPAIGN, ...more }), PAGE, "2026-12-31T00:00:00Z");
	const pay = (more: Record<string, unknown>) => ((r) => [r?.pay_model, r?.pay_min, r?.pay_max])(read(more));
	assert.deepEqual(pay({ payoutType: "perPost", primaryPayoutCents: 7500 }), ["post", 75, 75]);
	assert.deepEqual(pay({ payoutType: "pool" }), ["pool", 1000, 1000], "a prize is all of its budget");
	assert.deepEqual(pay({ cpmMinRateCents: 0 }), ["views", null, 1.5], "nothing is no least amount");
	assert.deepEqual([read({ status: "ended" })?.open, read({ submissionsOnHold: true })?.open, read({ private: true })?.open], [false, false, false]);
	assert.equal(read({ endDate: "2027-02-01T05:00:00.000Z" })?.ends_on, "2027-02-01");
	assert.equal(read({ metrics: { budgetSpentCents: 200_000 } })?.budget_left, 0);
	// Only a picture of the campaigns' own site, at an address of plain letters.
	for (const bannerUrl of ["https://elsewhere.example/a.jpg", "javascript:alert(1)", "https://crusercontent.com/a.jpg\") x", null]) assert.equal(read({ bannerUrl })?.image_url, "", String(bannerUrl));
});

test("a page that tells of no campaign, or of another one, gives none", () => {
	const none = (html: string) => assert.equal(readCampaignPage(html, PAGE, ""), null);
	none("");
	none("<html><body>Not found</body></html>");
	none(page({ ...CAMPAIGN, id: id(2) }));
	none(page({ ...CAMPAIGN, name: "" }));
	none(page(CAMPAIGN).slice(0, 900));
	assert.deepEqual(campaignPages(`<urlset><url><loc>${PAGE}</loc></url><url><loc>${PAGE}</loc></url><url><loc>https://contentrewards.com/c/campaigns</loc></url><url><loc>https://elsewhere.example/c/campaigns/${id(3)}</loc></url></urlset>`), [PAGE]);
});

const row = (n: number, title: string, more: Record<string, unknown> = {}) => ({ id: id(n), url: `https://www.clips.example.com/${n}`, title, brand: "", about: "", image_url: "", kinds: ["clipping"], platforms: ["tiktok"], topics: [], pay_model: "views", pay_min: 1, pay_max: 1, budget: null, budget_left: null, currency: "USD", apply: false, open: true, ends_on: null, read_at: ago(1), added_at: ago(1), hidden: false, ...more });
const world = (campaigns: object[]): FakeTables => fakeTables({ clip_campaigns: campaigns as never, clip_campaign_fits: [], site_industries: [{ id: "trade", label: "Trade", hidden: false }, { id: "food", label: "Food", hidden: false }] });
/** Claude, naming the campaigns with these titles by the numbers it was given of them, for the first page it was asked about or for pages by number; what it was asked is kept. */
function claude(...answers: Array<string[] | Record<string, string[]>>): { ask: Asker; asked: string[] } {
	const asked: string[] = [];
	const ask = async ({ prompt }: { prompt: string }) => {
		asked.push(prompt);
		const said = answers.shift() ?? [];
		return { json: { fits: Object.entries(Array.isArray(said) ? { 1: said } : said).map(([page, titles]) => ({ page, campaigns: titles.map((title) => prompt.match(new RegExp(`^(\\d+): "${title}"`, "m"))?.[1] ?? title) })) }, seen: new Set<string>() };
	};
	return { asked, ask: ask as unknown as Asker };
}

test("what fits an industry is asked once for everyone in it, and again only when newer campaigns were loaded", async () => {
	const db = world([row(1, "Tools", { added_at: ago(3) }), row(2, "A song", { added_at: ago(3) }), row(3, "Paint", { added_at: ago(3) })]);
	assert.deepEqual([await campaignsDue(db.client, []), await campaignsDue(db.client, ["trade"])], [true, true]);
	const { ask, asked } = claude(["Paint", "Tools", "Paint", "9", "x"], ["Ladders", "Tools"]);
	await fitCampaigns(db.client, ask, ["trade"]);
	const names = async (industries = ["trade"]) => (await campaignsFor(db.client, industries)).map((c) => c.title);
	assert.deepEqual([await names(), asked.length, await campaignsDue(db.client, ["trade"])], [["Paint", "Tools"], 1, false]);
	assert.ok(asked[0].includes("\n1: Trade\n") && asked[0].includes('"A song"') && !asked[0].includes("USD"));
	await fitCampaigns(db.client, ask, ["trade"]);
	assert.equal(asked.length, 1);
	// New ones are looked at beside those it was given before, not with those it passed over.
	db.tables.clip_campaigns.push(row(4, "Ladders", { added_at: new Date(Date.now() + 1000).toISOString() }));
	assert.equal(await campaignsDue(db.client, ["trade"]), true);
	await fitCampaigns(db.client, ask, ["trade"]);
	assert.ok(asked[1].includes('"Ladders"') && asked[1].includes('"Tools"') && !asked[1].includes('"A song"'));
	assert.deepEqual(await names(), ["Ladders", "Tools"]);
	// Two industries are one question: one that was asked about before has it again when the other is new, and one Claude forgot is asked about next time.
	db.tables.clip_campaign_fits = [];
	for (const c of db.tables.clip_campaigns) c.added_at = ago(1);
	const both = claude({ 1: ["Paint"], 2: ["A song"], 3: ["Tools"] }, { 1: ["Tools"] }, { 1: [] });
	await fitCampaigns(db.client, both.ask, ["trade", "food", "trade"]);
	assert.ok(both.asked[0].includes("\n1: Trade\n2: Food\n"));
	assert.deepEqual([both.asked.length, await names(), await names(["food"]), await campaignsDue(db.client, ["trade", "food"])], [1, ["Paint"], ["A song"], false]);
	db.tables.clip_campaign_fits = [];
	await fitCampaigns(db.client, both.ask, ["trade", "food"]);
	assert.deepEqual([await campaignsDue(db.client, ["trade"]), await campaignsDue(db.client, ["food"])], [false, true]);
	await fitCampaigns(db.client, both.ask, ["trade", "food"]);
	assert.ok(both.asked[2].includes("\n1: Food\n") && !both.asked[2].includes("Trade"));
	assert.deepEqual([await names(["food"]), await campaignsDue(db.client, ["trade", "food"])], [[], false]);
	// Two industries in turn, and one of both once.
	db.tables.clip_campaign_fits = [{ industry: "trade", area: "world", campaign_ids: [id(1), id(3)], finished_at: ago(0) }, { industry: "food", area: "world", campaign_ids: [id(2), id(1)], finished_at: ago(0) }];
	assert.deepEqual(await names(["trade", "food"]), ["Tools", "A song", "Paint"]);
});

test("nobody is told of a campaign they would have to film themselves for, and each says whether it takes clips or new videos", async () => {
	const kinds = { Clips: ["clipping"], Reposts: ["reposting", "sound"], Slides: ["slideshows", "ugc-with-face"], "A face": ["ugc-with-face"], "Who knows": [] };
	const db = world(Object.entries(kinds).map(([title, kinds], i) => row(i + 1, title, { kinds })));
	const { ask, asked } = claude(["Clips", "Reposts", "Slides", "A face", "Who knows"]);
	await fitCampaigns(db.client, ask, ["trade"]);
	assert.ok(!asked[0].includes("A face"));
	const fit = await campaignsFor(db.client, ["trade"]);
	assert.deepEqual(fit.map((c) => [c.title, c.takes]), [["Clips", ["clips"]], ["Reposts", ["clips", "new"]], ["Slides", ["new"]], ["Who knows", []]]);
	assert.deepEqual(fit.map((c) => takesClips([c])), [true, true, false, true]);
	assert.equal(takesClips([]), false);
});

test("a question that failed is asked again, and nothing is asked of an empty or missing list", async () => {
	const db = world([row(1, "Tools")]);
	const broken = (async () => Promise.reject(new Error("no answer"))) as unknown as Asker;
	await assert.rejects(fitCampaigns(db.client, broken, ["trade"]), /no answer/);
	assert.equal(await campaignsDue(db.client, ["trade"]), true);
	const { ask, asked } = claude(["Tools"]);
	await fitCampaigns(db.client, ask, ["trade"]);
	assert.deepEqual([(await campaignsFor(db.client, ["trade"])).length, asked.length], [1, 1]);
	const empty = world([]);
	await fitCampaigns(empty.client, ask, ["trade"]);
	const older = world([]);
	for (const table of ["clip_campaigns", "clip_campaign_fits"]) older.missing.add(table);
	await fitCampaigns(older.client, ask, ["trade"]);
	assert.deepEqual([asked.length, await campaignsDue(empty.client, ["trade"]), await campaignsDue(older.client, ["trade"]), await campaignsFor(older.client, ["trade"])], [1, false, false, []]);
});

test("a campaign is offered while it takes posts, and until two months after its page was read", async () => {
	const today = ago(0).slice(0, 10);
	const db = world([row(1, "Open", { ends_on: today }), row(2, "Ended", { ends_on: ago(1).slice(0, 10) }), row(3, "On hold", { open: false }), row(4, "Taken off", { hidden: true }), row(5, "Read long ago", { read_at: ago(61) }), row(6, "Read lately", { read_at: ago(59) })]);
	assert.deepEqual((await campaignsOf(db.client, [6, 5, 4, 3, 2, 1].map(id))).map((c) => c.title), ["Read lately", "Open"]);
	assert.deepEqual(await campaignsOf(db.client, []), []);
});

test("Claude is told what a campaign says, pays and takes, in one line", () => {
	const of = (more: object) => campaignLine({ id: "", url: "", title: "Tools", brand: "Sample", about: "Show\nthem", imageUrl: "", takes: [], platforms: ["tiktok", "x"], payModel: "views", payMin: 1, payMax: 1, budgetLeft: null, currency: "USD", apply: false, endsOn: "", readAt: "", kinds: ["clipping", "ugc"], topics: ["Business"], ...more }, 7);
	assert.equal(of({}), '7: "Tools"; by "Sample"; "Show them"; clipping or ugc; Business; 1 USD for 1,000 views; tiktok, x');
	assert.equal(of({ brand: "", about: "", kinds: [], topics: [], platforms: [], payMin: 0.5, payMax: 2 }), '7: "Tools"; 0.5 to 2 USD for 1,000 views');
	assert.ok(of({ payMin: null, payMax: 3, payModel: "post" }).includes("; up to 3 USD for each accepted post; "));
	assert.ok(!of({ payMin: null, payMax: null }).includes("USD"));
	assert.equal(campaignSite({ url: "https://www.clips.example.com/a?b" }), "clips.example.com");
});

test("the site's owner sees the list, finds a campaign by its words and takes it off every plan", async () => {
	const db = planWorld();
	const restore = useSite(() => db);
	try {
		db.tables.clip_campaigns = [row(1, "Tools", { brand: "Sample" }), row(2, "A song", { about: "Tools of the trade" }), row(3, "Ended", { open: false, read_at: ago(5) })];
		const get = async (query: string, who = OWNER) => await call(GET, "GET", {}, who, undefined, { query });
		assert.notEqual((await get("", MAKER)).status, 200, "nobody else");
		assert.notEqual((await call(PATCH, "PATCH", {}, MAKER, { id: id(1), hidden: true })).status, 200);
		const first = (await get("")).body as { open: number; total: number; readAt: string; campaigns: unknown[] };
		assert.deepEqual([first.open, first.total, first.campaigns], [2, 3, []]);
		const titles = (body: Record<string, unknown>) => (body.campaigns as Array<{ title: string; hidden: boolean }>).map((c) => [c.title, c.hidden]);
		assert.deepEqual(titles((await get("?search=tools")).body), [["Tools", false], ["A song", false]]);
		assert.deepEqual(titles((await get(`?search=${encodeURIComponent("tools, (sample)")}`)).body), [["Tools", false]]);
		const off = await call(PATCH, "PATCH", {}, OWNER, { id: id(1), hidden: true, search: "" });
		assert.deepEqual([off.status, off.body.open, titles(off.body)], [200, 1, [["Tools", true]]]);
		const back = await call(PATCH, "PATCH", {}, OWNER, { id: id(1), hidden: false, search: "sample" });
		assert.deepEqual([back.body.open, titles(back.body)], [2, [["Tools", false]]]);
		for (const bad of [{ id: "x", hidden: true }, { id: id(1) }, null]) assert.equal((await call(PATCH, "PATCH", {}, OWNER, bad)).status, 400);
		db.missing.add("clip_campaigns");
		const older = await get("");
		assert.deepEqual([older.status, /database update/.test(String(older.body.error))], [409, true]);
	} finally {
		restore();
	}
});
