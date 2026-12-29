/**
 * The posts that did best: read from the service an account is on, or with the person's own Apify
 * key, ranked against what each account usually gets, and kept private or shared as they should be.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fakeTables } from "./helpers/fake-tables";
import { apifyCost, readApifyPosts } from "../integrations/apify";
import { highLevelPosts } from "../integrations/highlevel/posts";
import { readUploadPostPosts } from "../integrations/upload-post/posts";
import { webPosts } from "../lib/business/answers";
import { bestPosts, goneQuiet, keepWebPosts, postNumbers, rankPosts, readMarketPosts, readNext, readOwnPosts } from "../lib/business/post-numbers";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";

process.env.CREDENTIALS_KEY = "test-credentials-key";
const U = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const row = (account_id: string, n: number, over = {}) => ({ account_id, post_id: `${account_id}${n}`, url: `https://x.example/${account_id}${n}`, text: `Post ${n}`, posted_at: ago(n), views: null as number | null, likes: 10 as number | null, comments: 0 as number | null, shares: null as number | null, via: "apify", read_at: ago(0), ...over });

test("a post is ranked against its own account's usual, by views where there are views", () => {
	const rows = [
		...[100, 100, 100, 900].map((views, i) => row("big", i + 1, { views, likes: 1000 - views })),
		...[10, 10, 10, 60].map((likes, i) => row("small", i + 1, { likes })),
		// Too few posts to have a usual, and one too old to count.
		...[1, 1, 500].map((likes, i) => row("few", i + 1, { likes })),
		row("small", 400, { likes: 9999 }),
	];
	const best = rankPosts(rows, (id) => ({ name: id, platform: "tiktok" }), 5, NOW);
	assert.deepEqual(best.map((p) => [p.account, p.times]), [["big", 9], ["small", 6]]);
	assert.deepEqual(rankPosts([1, 2, 3, 4].map((i) => row("none", i, { likes: null, comments: null })), () => ({ name: "", platform: "" }), 5, NOW), []);
});

test("each account's best comes before any account's second", () => {
	const rows = [...[1, 1, 1, 1, 50, 40, 30].map((views, i) => row("lucky", i + 1, { views })), ...[600, 600, 600, 700].map((views, i) => row("steady", i + 1, { views }))];
	const best = (max: number) => rankPosts(rows, (id) => ({ name: id, platform: "youtube" }), max, NOW).map((p) => [p.account, p.views]);
	assert.deepEqual(best(3), [["lucky", 50], ["steady", 700], ["lucky", 40]]);
	assert.deepEqual(best(9).length, 4);
});

test("an account that stopped posting is not learned from; one with no known date is", () => {
	assert.deepEqual([ago(200).slice(0, 10), ago(20).slice(0, 10), ""].map((day) => goneQuiet(day, NOW)), [true, false, false]);
});

test("HighLevel's published posts, with what it counts and no views", () => {
	const posts = highLevelPosts({ results: { posts: [
		{ _id: "h1", postId: "p1", status: "published", previewLink: "https://www.instagram.com/p/1", summary: "A  tour", publishedAt: "2026-12-01T00:00:00Z", insights: { like: 12, share: 3, comment: 5 } },
		{ _id: "h2", status: "published", previewLink: "javascript:alert(1)", summary: null, displayDate: "2026-12-02T00:00:00Z" },
		{ _id: "h3", status: "scheduled" },
	] } });
	assert.deepEqual(posts[0], { postId: "p1", url: "https://www.instagram.com/p/1", text: "A tour", postedAt: "2026-12-01T00:00:00.000Z", views: null, likes: 12, comments: 5, shares: 3 });
	assert.deepEqual([posts.length, posts[1].postId, posts[1].url, posts[1].likes], [2, "h2", "", null]);
	assert.deepEqual(highLevelPosts({}), []);
});

test("Upload-Post's list, then the numbers of each post; one without numbers stays", async () => {
	const asked: string[] = [];
	const posts = await readUploadPostPosts("k", "jane", "tiktok", 5, async (input) => {
		const url = new URL(String(input));
		asked.push(url.pathname.split("/").pop() ?? "");
		if (url.pathname.endsWith("/media")) return json({ media: [{ id: "1", caption: "Hi", permalink: "https://t.example/1", timestamp: "2026-12-01T00:00:00Z" }, { id: "2", caption: null }] });
		assert.deepEqual([url.searchParams.get("platform"), url.searchParams.get("user")], ["tiktok", "jane"]);
		return url.searchParams.get("platform_post_id") === "1" ? json({ platforms: { tiktok: { post_metrics: { views: 50, likes: 4, comments: 1, shares: 0 } } } }) : json({}, 429);
	});
	assert.deepEqual(posts.map((p) => [p.postId, p.views, p.likes, p.shares]), [["1", 50, 4, 0], ["2", null, null, null]]);
	assert.deepEqual(asked, ["media", "post-analytics", "post-analytics"]);
	await assert.rejects(readUploadPostPosts("k", "jane", "tiktok", 5, async () => json({}, 401)), /401/);
});

test("an Apify run asks for a limited number of posts, with the key in the header only", async () => {
	const got = await readApifyPosts("apify_api_secret", "instagram", [{ handle: "a", url: "https://www.instagram.com/a" }], 7, async (input, init) => {
		assert.ok(!String(input).includes("secret") && String(input).includes("apify~instagram-scraper/run-sync-get-dataset-items"));
		assert.equal(new Headers(init?.headers).get("authorization"), "Bearer apify_api_secret");
		assert.equal(JSON.parse(String(init?.body)).resultsLimit, 7);
		return json([{ id: "1", ownerUsername: "a", url: "https://www.instagram.com/p/1", likesCount: -1, videoPlayCount: 80 }, { error: "not_found" }]);
	});
	assert.deepEqual(got.map((g) => [g.owner, g.post.views, g.post.likes]), [["a", 80, null]]);
	assert.ok(apifyCost("facebook", 16) < 0.1);
});

const realFetch = globalThis.fetch;
let runs: Array<{ url: string; body: { directUrls?: string[] } }> = [];
beforeEach(() => {
	runs = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		assert.ok(url.startsWith("https://api.apify.com/"), url);
		const body = JSON.parse(String(init?.body));
		runs.push({ url, body });
		if (url.includes("tiktok")) return json({ error: "no credit" }, 402);
		return json((body.directUrls as string[]).flatMap((u) => [5, 5, 5, 40].map((likes, i) => ({ id: `${u}-${i}`, ownerUsername: u.split("/").pop()?.toUpperCase(), url: `${u}/p/${i}`, caption: `Post ${i}`, timestamp: ago(i + 1), likesCount: likes }))));
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const social = (id: string, platform: string, url: string) => ({ id, user_id: U, platform, display_name: `My ${platform}`, publisher: "none", status: "ok", profile_url: url });
function world() {
	const db = fakeTables({
		user_social_connections: [social("s1", "instagram", "https://www.instagram.com/jane"), social("s2", "tiktok", "https://www.tiktok.com/@jane"), social("s3", "linkedin", "https://www.linkedin.com/in/jane")],
		business_profiles: [{ user_id: U, website: null, industries: ["real-estate"], reach: "international", places: [], filled_by: "person" }],
		places: [],
		site_industries: [{ id: "real-estate", label: "Real estate" }],
	});
	const account = (id: string, platform: string, handle: string, url: string) => ({ id, platform, handle, profile_url: url, name: handle, about: "", source_url: "", industries: ["real-estate"], areas: ["world"], area: null, style: "", last_post_on: null });
	db.client.rpc = async () => ({ data: [account("a1", "instagram", "nychomes", "https://www.instagram.com/nychomes"), account("a2", "threads", "x", "https://www.threads.net/@x")], error: null });
	return db;
}
const addKey = (db: ReturnType<typeof world>) => saveProviderConnection(db.client, U, "apify", { apiKey: "apify_api_0123456789abcdefghij" }, { accountId: "z" });

test("without a key nothing is asked of Apify, and it says what a key would read", async () => {
	const db = world();
	assert.deepEqual([await readOwnPosts(db.client, U), await readMarketPosts(db.client, U), runs.length], [[], [], 0]);
	const got = await postNumbers(db.client, U);
	assert.deepEqual([got.hasApify, got.own.accounts, got.own.needApify, got.own.usd, got.market.accounts, got.market.needApify], [false, 0, 2, 0, 0, 1]);
});

test("their own posts stay theirs; the industry's are read once and do not say who asked", async () => {
	const db = world();
	await addKey(db);
	const before = await postNumbers(db.client, U);
	assert.deepEqual([before.own.accounts, before.market.accounts, before.own.usd > 0 && before.own.usd < 0.2], [2, 1, true]);
	assert.deepEqual(await readOwnPosts(db.client, U), ["My tiktok"]);
	db.tables.industry_accounts = [{ id: "a1", last_post_on: null }];
	assert.deepEqual(await readMarketPosts(db.client, U), []);
	const got = await postNumbers(db.client, U);
	assert.deepEqual([got.own.posts.map((p) => [p.account, p.times]), got.market.posts.map((p) => [p.account, p.times])], [[["My instagram", 8]], [["nychomes", 8]]]);
	assert.ok(!JSON.stringify(db.tables.industry_posts).includes(U) && db.tables.own_posts.every((p) => p.user_id === U && p.via === "apify"));
	assert.match(String(db.tables.industry_accounts[0].last_post_on), /^\d{4}-\d\d-\d\d$/, "the newest post dates the account for everyone");
	assert.equal(got.market.accounts, 0);
	const asked = runs.length;
	await readMarketPosts(db.client, U);
	assert.equal(runs.length, asked);
	assert.deepEqual((await postNumbers(db.client, OTHER)).own.posts, []);
});

test("a shared key reads the same, and says that somebody else pays", async () => {
	const db = world();
	db.tables.user_key_shares = [{ id: "k1", owner_id: OTHER, user_id: U, provider: "apify", in_use: true }];
	assert.deepEqual([(await postNumbers(db.client, U)).hasApify, (await postNumbers(db.client, U)).sharedKey], [false, false], "a share without its key pays for nothing");
	await saveProviderConnection(db.client, OTHER, "apify", { apiKey: "apify_api_0123456789abcdefghij" }, { accountId: "z" });
	const got = await postNumbers(db.client, U);
	assert.deepEqual([got.hasApify, got.sharedKey, got.own.accounts, got.own.usd > 0], [true, true, 2, true]);
	assert.equal((await postNumbers(db.client, OTHER)).sharedKey, false);
	db.tables.user_key_shares[0].in_use = false;
	await addKey(db);
	assert.deepEqual([(await postNumbers(db.client, U)).hasApify, (await postNumbers(db.client, U)).sharedKey], [true, false]);
});

const SOURCE = "https://news.example/best";
const webPost = (over = {}) => ({ account: "https://www.instagram.com/jane", url: "https://www.instagram.com/p/9", text: "A tour", posted_on: "", views: "12,400", likes: "", comments: "", shares: "", source_url: SOURCE, ...over });

test("a number from the web needs a page Claude was given, and is never guessed or led elsewhere", () => {
	const got = webPosts({ posts: [
		webPost(),
		webPost({ url: "https://evil.example/p", text: "Led away" }),
		webPost({ views: "12.4K", text: "Not digits" }),
		webPost({ source_url: "https://remembered.example", text: "From memory" }),
		webPost({ account: "Jane", text: "Nobody" }),
		null,
	] }, [`${SOURCE}/`]);
	assert.deepEqual(got.map((p) => [p.subject, p.url, p.views, p.likes, p.posted_at]), [["instagram:jane", "https://www.instagram.com/p/9", 12400, null, null], ["instagram:jane", "", 12400, null, null]]);
	assert.deepEqual([webPosts({}, []), webPosts(null, [])], [[], []]);
});

test("web numbers stand in only for an account no service gave a number of", () => {
	const name = (id: string) => ({ name: id, platform: "tiktok" });
	const web = (id: string, over = {}) => row(id, 9, { via: "web", source_url: SOURCE, views: 900, posted_at: null, ...over });
	const measured = [5, 5, 5, 40].map((likes, i) => row("a", i + 1, { likes }));
	// "b" is read by a service that gave no numbers; "c" is old.
	const rows = [web("a"), web("b"), web("c", { posted_at: ago(400) }), ...measured, row("b", 1, { likes: null, comments: null })];
	assert.deepEqual(bestPosts(rows, name, 6, NOW).posts.map((p) => [p.account, p.times, p.sourceUrl]), [["a", 8, ""], ["b", null, SOURCE]]);
});

test("what the web says of their posts is theirs alone, replaced by the next, and hidden once Apify has read the account", async () => {
	const db = world();
	const found = (over = {}) => webPosts({ posts: [webPost(over), webPost({ account: "https://www.instagram.com/stranger", url: "" })] }, [SOURCE]);
	await keepWebPosts(db.client, U, found({ url: "https://www.instagram.com/p/8" }));
	await keepWebPosts(db.client, U, found());
	assert.deepEqual(db.tables.own_posts.map((p) => [p.user_id, p.account_id, p.url]), [[U, "s1", "https://www.instagram.com/p/9"]]);
	assert.deepEqual((await postNumbers(db.client, U)).own.posts.map((p) => [p.account, p.times, p.views]), [["My instagram", null, 12400]]);
	assert.equal(db.tables.industry_posts?.length ?? 0, 0);
	await addKey(db);
	await readOwnPosts(db.client, U);
	assert.deepEqual((await postNumbers(db.client, U)).own.posts.map((p) => p.times), [8]);
});

test("a web number does not stop an industry account from being read with Apify", async () => {
	const db = world();
	db.tables.industry_posts = [row("a2", 1, { via: "web", views: 700, source_url: SOURCE }), row("a1", 1, { via: "web", views: 500, source_url: SOURCE })];
	const before = await postNumbers(db.client, U);
	assert.deepEqual([before.market.posts.map((p) => p.account), before.market.needApify], [["x", "nychomes"], 1]);
	await addKey(db);
	await readMarketPosts(db.client, U);
	assert.deepEqual((await postNumbers(db.client, U)).market.posts.map((p) => [p.account, p.times]), [["nychomes", 8], ["x", null]]);
});

test("accounts never read come first, the person's own area and the last found before the others; one read this week waits", () => {
	const a = (id: string, foundAt: string, readAt = "", platform = "instagram", home = true) => ({ id, platform, foundAt, readAt, home });
	const all = [a("read long ago", ago(30), ago(8)), a("read", ago(30), ago(2)), a("old", ago(30)), a("new", ago(1)), a("unreadable", ago(0), "", "threads"), a("next town", ago(0), "", "instagram", false)];
	assert.deepEqual(readNext(all, NOW).map((x) => x.id), ["new", "old", "next town", "read long ago"]);
	assert.equal(readNext(Array.from({ length: 12 }, (_, i) => a(`${i}`, ago(i))), NOW).length, 8);
});

test("an account Apify finds nothing for does not take a place again this week; a failed run counts for none", async () => {
	const db = world();
	await addKey(db);
	const accounts = [...Array.from({ length: 9 }, (_, i) => ["instagram", `m${i}`]), ["tiktok", "t"]].map(([platform, id]) => ({ id, platform, handle: id, profile_url: platform === "tiktok" ? `https://www.tiktok.com/@${id}` : `https://www.instagram.com/${id}`, name: id, about: "", source_url: "", industries: [], areas: ["world"], area: null, style: "", last_post_on: null }));
	db.client.rpc = async () => ({ data: accounts, error: null });
	// The TikTok one was found last, and the higher the number the later the others were.
	db.tables.industry_accounts = accounts.map((x, i) => ({ id: x.id, last_post_on: null, posts_read_at: null, found_at: ago(20 - i) }));
	const answer = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const got = await answer(input, init);
		return got.ok ? json(((await got.json()) as Array<{ ownerUsername: string }>).filter((p) => p.ownerUsername !== "M8")) : got;
	}) as typeof fetch;
	assert.deepEqual((await readMarketPosts(db.client, U)).sort(), ["m8", "t"]);
	const read = () => db.tables.industry_accounts.filter((x) => x.posts_read_at).map((x) => x.id);
	assert.deepEqual(read(), ["m2", "m3", "m4", "m5", "m6", "m7", "m8"]);
	runs = [];
	assert.deepEqual(await readMarketPosts(db.client, U), ["t"]);
	assert.deepEqual(runs.flatMap((r) => r.body.directUrls ?? []).sort(), ["https://www.instagram.com/m0", "https://www.instagram.com/m1"]);
});
