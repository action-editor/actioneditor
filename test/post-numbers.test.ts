/**
 * The posts that did best: read from the service an account is on, or with the person's own Apify
 * key, ranked against what each account usually gets, and kept private or shared as they should be.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { apify, MONTH_ENDS, type RunInput } from "./helpers/fake-apify";
import { fakeTables } from "./helpers/fake-tables";
import { apifyCost, apifyCredit, apifyRecent, readApifyPosts } from "../integrations/apify";
import { highLevelPosts } from "../integrations/highlevel/posts";
import { readUploadPostPosts } from "../integrations/upload-post/posts";
import { webPosts } from "../lib/business/answers";
import type { RankedPost } from "../lib/business/plan";
import { bestPosts, goneQuiet, inTurn, isStrong, keepWebPosts, marketPosts, olderPosts, paceOf, postNumbers, postsToLearnFrom, publishedPosts, quietSince, rankPosts, readMarketPosts, readNext, readOwnPosts, readPublicPosts, recentPosts, shownPosts, withOlder } from "../lib/business/post-numbers";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";
import { seal } from "../lib/credentials/seal";
import { saveSiteApify, siteApifySettings } from "../lib/site-ai/apify";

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
		...[10, 10, 10, 40].map((likes, i) => row("small", i + 1, { likes })),
		// Too few posts to have a usual, and one too old to count.
		...[1, 1, 500].map((likes, i) => row("few", i + 1, { likes })),
		row("small", 400, { likes: 9999 }),
	];
	const best = rankPosts(rows, (id) => ({ name: id, platform: "tiktok" }), 5, NOW);
	assert.deepEqual(best.map((p) => [p.account, p.times]), [["big", 9], ["small", 4]]);
	assert.deepEqual(rankPosts([1, 2, 3, 4].map((i) => row("none", i, { likes: null, comments: null })), () => ({ name: "", platform: "" }), 5, NOW), []);
});

test("each account's best comes before any account's second", () => {
	const rows = [...[1, 1, 1, 1, 50, 40, 30].map((views, i) => row("lucky", i + 1, { views })), ...[600, 600, 600, 700].map((views, i) => row("steady", i + 1, { views }))];
	const best = (max: number) => rankPosts(rows, (id) => ({ name: id, platform: "youtube" }), max, NOW).map((p) => [p.account, p.views]);
	assert.deepEqual(best(3), [["lucky", 50], ["steady", 700], ["lucky", 40]]);
	assert.deepEqual(best(9).length, 4);
});

test("of posts that did equally well, one of an account the site's owner named comes first", () => {
	const rows = [...[900, 900, 900, 9000].map((views, i) => row("other", i + 1, { views })), ...[900, 900, 900, 2700].map((views, i) => row("named", i + 1, { views })), ...[20, 20, 20, 400].map((views, i) => row("named, small", i + 1, { views }))];
	const best = rankPosts(rows, (id) => ({ name: id, platform: "tiktok", picked: id.startsWith("named") }), 9, NOW);
	assert.deepEqual(best.map((p) => [p.account, p.times]), [["named", 3], ["other", 10], ["named, small", 20]]);
});

test("a post that many saw comes before one that beat a small usual, whoever posted it", () => {
	const rows = [...[20, 20, 20, 400].map((views, i) => row("tiny", i + 1, { views })), ...[900, 900, 900, 3000, 2700].map((views, i) => row("known", i + 1, { views })), ...[30, 30, 30, 90].map((likes, i) => row("photos", i + 1, { likes }))];
	const best = rankPosts(rows, (id) => ({ name: id, platform: "tiktok" }), 9, NOW);
	assert.deepEqual(best.map((p) => [p.account, p.views ?? p.likes, isStrong(p)]), [["known", 3000, true], ["photos", 90, true], ["known", 2700, true], ["tiny", 400, false]]);
	assert.equal(isStrong({ views: 5000, likes: 1, comments: null, shares: null, times: 1.9 }), false);
});

const profile = (id: string) => ({ id, platform: "youtube", url: `https://x.example/${id}` });
test("Claude is told of all the newest posts of a profile, and how each did, not only of the best", () => {
	const rows = [...[100, 100, 100, 500].map((views, i) => row("a", i + 1, { views })), row("a", 370, { views: 9 }), row("a", 3, { post_id: "seen", via: "web", views: 7 }), row("b", 200, { views: 40 }), row("off", 1)];
	const got = recentPosts(rows, [profile("b"), profile("a"), profile("none")], NOW);
	assert.deepEqual(got.map((p) => [p.url, p.posts.map((x) => [x.views, x.times])]), [["https://x.example/b", [[40, null]]], ["https://x.example/a", [[100, 1], [100, 1], [100, 1], [500, 5]]]]);
	const many = (id: string) => Array.from({ length: 70 }, (_, i) => row(id, i + 1, { views: 5 }));
	const count = (ids: string[]) => recentPosts(ids.flatMap(many), ids.map(profile), NOW).map((p) => p.posts.length);
	assert.deepEqual([count(["a"]), count(["a", "b", "c", "d", "e"])], [[40], [32, 32, 32, 32, 32]]);
});

test("older posts of a profile are kept beside those read again; one that was taken down goes", () => {
	const kept = [row("a", 2, { views: 1 }), row("a", 3), row("a", 30), row("a", 400), row("a", 31, { posted_at: null }), row("b", 90)];
	// A post from long ago that is pinned to the top does not make what lies between look new.
	const read = [row("a", 1), row("a", 2, { views: 8 }), row("a", 4), row("a", 5), row("a", 6), row("a", 7), row("a", 300, { views: 7 })];
	const got = withOlder(kept, read, NOW);
	assert.deepEqual(got.map((r) => r.post_id), ["b90", "a1", "a2", "a4", "a5", "a6", "a7", "a300", "a30"]);
	assert.equal(got.find((r) => r.post_id === "a2")?.views, 8);
	assert.equal(withOlder(Array.from({ length: 90 }, (_, i) => row("a", i + 10)), read, NOW).length, 60);
	assert.deepEqual(withOlder(kept, [], NOW), kept);
});

test("the posts ideas rest on are shown, then the best of the others, and none that teaches nothing", () => {
	const posts = Array.from({ length: 12 }, (_, i) => ({ url: `https://x.example/${i}`, accountId: `a${i}` }) as RankedPost);
	const shown = shownPosts(posts, ["https://x.example/11", "https://x.example/9", ""], ["https://x.example/0"]);
	assert.deepEqual(shown.map((p) => p.accountId), ["a9", "a11", "a1", "a2", "a3", "a4", "a5", "a6"]);
	assert.deepEqual(inTurn([["a", "b", "c"], ["b", "d"]], (x) => x), ["a", "b", "d", "c"]);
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

const A = { handle: "a", url: "https://www.instagram.com/a" };

test("an Apify run asks for a limited number of posts, with the key in the header only", async () => {
	const found = [{ id: "1", ownerUsername: "a", url: "https://www.instagram.com/p/1", likesCount: -1, videoPlayCount: 80 }, { error: "not_found" }, { error: "not_found", username: "b" }, { error: "private", username: "c" }, { error: "no_items", username: "d", requestErrorMessages: ["Error: BLOCKED"] }];
	const got = await readApifyPosts("apify_api_secret", "instagram", [A], 7, apify((input, url) => {
		assert.match(url, /\/acts\/apify~instagram-scraper\/runs\?timeout=\d+$/);
		assert.equal(input.resultsLimit, 7);
		return found;
	}));
	assert.deepEqual([got.posts.map((g) => [g.owner, g.post.views, g.post.likes]), got.gone, got.unread, got.whole], [[["a", 80, null]], ["b"], ["d"], true]);
	assert.ok(apifyCost("facebook", 16) < 0.1 && ["instagram", "tiktok", "youtube", "facebook"].every((p) => apifyRecent(p) >= 30 && apifyCost(p, apifyRecent(p)) < 0.2));
});

test("a caption cut in the middle of an emoji, or with a sign no database takes, does not lose the posts read with it", async () => {
	const captions = [`${"a".repeat(299)}😀 more`, "Short 😀", "Half \ud83d and\0 done"];
	const got = await readApifyPosts("apify_api_x", "instagram", [A], 7, apify(() => captions.map((caption, i) => ({ id: `${i}`, ownerUsername: "a", url: `https://www.instagram.com/p/${i}`, caption, likesCount: 1 }))));
	assert.deepEqual(got.posts.map((g) => g.post.text), ["a".repeat(299), "Short 😀", "Half  and done"]);
	assert.ok(got.posts.every((g) => g.post.text.isWellFormed()));
});

test("a run is waited for until it is over; one that ran out of time gives what it had, and one with nothing is no reading", async () => {
	const read = (says: Array<string | number>, items: unknown[] = [{ id: "1", ownerUsername: "a" }]) => readApifyPosts("apify_api_x", "instagram", [A], 7, apify(() => items, says));
	const waited = await read(["RUNNING", 502, "RUNNING", "SUCCEEDED"]);
	assert.deepEqual([waited.posts.length, waited.whole], [1, true]);
	// Of a profile it had barely begun with, what came may be old posts pinned to its top.
	const cut = await read(["TIMED-OUT"], ["a", "a", "a", "a", "b", "b", "b"].map((ownerUsername, i) => ({ id: String(i), ownerUsername })));
	assert.deepEqual([cut.posts.map((p) => p.owner), cut.whole], [["a", "a", "a", "a"], false]);
	await assert.rejects(read(["TIMED-OUT"], []), /TIMED-OUT/);
	await assert.rejects(read(["FAILED"], []), /FAILED/);
	assert.deepEqual(await read(["SUCCEEDED"], []), { posts: [], gone: [], unread: [], whole: true });
	await assert.rejects(readApifyPosts("apify_api_x", "instagram", [A], 7, apify(() => json({ error: { type: "actor-memory-limit-exceeded" } }, 402))), /402/);
});

test("half of a YouTube reading is Shorts; TikTok says when there is no such profile, YouTube only when there are no videos", async () => {
	const read = (platform: string, items: unknown[]) => readApifyPosts("apify_api_x", platform, [A], apifyRecent(platform), apify((input) => {
		if (platform === "youtube") assert.deepEqual([input.maxResults, input.maxResultsShorts], [20, 20]);
		return items;
	}));
	assert.deepEqual((await read("youtube", [{ error: "CHANNEL_HAS_NO_SHORTS", input: "https://x.example/a" }])).gone, []);
	assert.deepEqual((await read("tiktok", [{ errorCode: "NOT_FOUND", error: "none", url: "https://www.tiktok.com/@a" }, { errorCode: "PRIVATE", url: "https://www.tiktok.com/@b" }])).gone, ["https://www.tiktok.com/@a"]);
});

const realFetch = globalThis.fetch;
/** What was asked of Apify, and what it leaves out or adds, and how its runs end. */
let runs: RunInput[] = [];
type Post = { ownerUsername: string };
const answering = (change: (posts: Post[]) => unknown[] = (posts) => posts, says?: string[]) => {
	globalThis.fetch = apify((input, url) => {
		runs.push(input);
		if (url.includes("tiktok")) return json({ error: "no credit" }, 402);
		return change((input.directUrls ?? []).flatMap((u) => [5, 5, 5, 40].map((likes, i) => ({ id: `${u}-${i}`, ownerUsername: u.split("/").pop()?.toUpperCase() ?? "", url: `${u}/p/${i}`, caption: `Post ${i}`, timestamp: ago(i + 1), likesCount: likes }))));
	}, says);
};
beforeEach(() => {
	runs = [];
	answering();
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

const SITE_KEY = "apify_api_site_0123456789abcdefghij";
/** A site that pays for first readings, and somebody without a key who said yes to its newsletter. */
function giving(site = {}, user = {}) {
	const db = world();
	db.tables.site_ai = [{ id: true, sealed_apify_key: seal("site-ai", "apify", SITE_KEY), apify_key_hint: "ghij", first_readings_on: true, first_readings_limit: 100, ...site }];
	db.tables.users = [{ id: U, email_opt_in: true, ...user }];
	db.tables.provider_usage = [];
	return db;
}
/** Every platform answers, `each` posts of a profile; `keys`: which ones were used. */
function playing(each = 4) {
	const keys: string[] = [];
	globalThis.fetch = apify((input, url, key) => {
		keys.push(key);
		runs.push(input);
		const tiktok = url.includes("tiktok");
		const who = tiktok ? (input.profiles as string[]) : (input.directUrls ?? []).map((u) => u.split("/").pop() ?? "");
		return who.flatMap((name) => Array.from({ length: each }, (_, i) => (tiktok ? { id: `${name}-${i}`, authorMeta: { name }, playCount: 10, createTimeISO: ago(i) } : { id: `${name}-${i}`, ownerUsername: name, likesCount: 5, timestamp: ago(i) })));
	});
	return keys;
}

test("somebody without a key has their own posts read once on the site's, for a few cents, and nothing else", async () => {
	const db = giving();
	const keys = playing();
	const own = async () => {
		const { own: o, hasApify } = await postNumbers(db.client, U);
		return [hasApify, o.accounts, o.free, o.needApify, o.usd];
	};
	assert.deepEqual(await own(), [false, 2, true, 0, 0]);
	assert.deepEqual(await readMarketPosts(db.client, U), []);
	assert.equal(runs.length, 0, "what others post is not on the site");
	assert.deepEqual(await readOwnPosts(db.client, U), []);
	assert.deepEqual([keys, runs.map((r) => r.resultsLimit ?? r.resultsPerPage), db.tables.own_posts.length], [[SITE_KEY, SITE_KEY], [27, 21], 8]);
	const [used] = db.tables.provider_usage;
	assert.deepEqual([db.tables.provider_usage.length, used.user_id, used.provider, used.capability, used.model, used.billed_to, used.output_units], [1, U, "apify", "first_reading", "instagram tiktok", "site_key", 8]);
	assert.ok(Number(used.cost_cents) > 10 && Number(used.cost_cents) <= 20);
	assert.deepEqual(await own(), [false, 0, false, 2, 0]);
	await readOwnPosts(db.client, U);
	assert.equal(runs.length, 2);
	assert.ok(!JSON.stringify(db.tables).includes(SITE_KEY));
});

test("the site pays for nobody who has a key, said no to the newsletter or comes after its month is used up", async () => {
	const keys = playing();
	const month = [{ id: "x", user_id: OTHER, provider: "apify", capability: "first_reading", billed_to: "site_key", output_units: 0, created_at: ago(0) }];
	for (const [site, user, usage] of [[{ first_readings_on: false }, {}, []], [{ sealed_apify_key: null }, {}, []], [{ first_readings_limit: 1 }, {}, month], [{}, { email_opt_in: null }, []], [{}, { email_opt_in: false }, []]] as const) {
		const db = giving(site, user);
		db.tables.provider_usage = [...usage];
		assert.deepEqual([(await postNumbers(db.client, U)).own.free, await readOwnPosts(db.client, U), keys.length], [false, [], 0], JSON.stringify([site, user]));
	}
	const db = giving();
	await addKey(db);
	assert.equal((await postNumbers(db.client, U)).own.free, false);
	await readOwnPosts(db.client, U);
	assert.deepEqual([[...new Set(keys)], db.tables.provider_usage.length], [["apify_api_0123456789abcdefghij"], 0]);
});

test("a first reading that came to nothing can be tried again, three times in all", async () => {
	const db = giving();
	globalThis.fetch = apify(() => json({}, 402));
	for (let i = 0; i < 4; i++) await readOwnPosts(db.client, U);
	assert.deepEqual([db.tables.provider_usage.map((r) => r.output_units), (await postNumbers(db.client, U)).own.free], [[0, 0, 0], false]);
	db.tables.provider_usage.pop();
	playing();
	await readOwnPosts(db.client, U);
	assert.deepEqual([db.tables.provider_usage.map((r) => r.output_units), (await postNumbers(db.client, U)).own.free], [[0, 0, 8], false]);
});

test("of a business with many profiles the site reads four, and the others are named", async () => {
	const db = giving();
	playing();
	const accounts = ["a", "b", "c", "d", "e"].map((handle) => ({ platform: "instagram", handle, profileUrl: `https://www.instagram.com/${handle}` }));
	const got = await readPublicPosts(db.client, U, accounts);
	assert.deepEqual([[...new Set(got.rows.map((r) => r.account_id))].length, got.failed, runs.map((r) => r.resultsLimit)], [4, ["e"], [13]]);
	assert.ok(Number(db.tables.provider_usage[0].cost_cents) <= 20);
});

test("the site's Apify key is tried before it is kept, sealed, and never answered back", async () => {
	const db = world();
	db.tables.provider_usage = [{ id: "x", provider: "apify", billed_to: "site_key", created_at: ago(0) }, { id: "y", provider: "anthropic", billed_to: "site_key", created_at: ago(0) }];
	let status = 401;
	globalThis.fetch = (async (input: RequestInfo | URL) => (assert.match(String(input), /\/users\/me$/), json({ data: { id: "acc", username: "site" } }, status))) as typeof fetch;
	await assert.rejects(saveSiteApify(db.client, OTHER, { key: SITE_KEY }), /did not accept/);
	await assert.rejects(saveSiteApify(db.client, OTHER, { key: "short" }), /does not look like/);
	for (const limit of [-1, 1.5, 100_001]) await assert.rejects(saveSiteApify(db.client, OTHER, { limit }), /whole number/);
	assert.equal(db.tables.site_ai?.length ?? 0, 0);
	status = 200;
	await saveSiteApify(db.client, OTHER, { key: ` ${SITE_KEY} ` });
	await saveSiteApify(db.client, OTHER, { on: true, limit: 7 });
	const settings = await siteApifySettings(db.client);
	assert.deepEqual([settings.keyHint, settings.on, settings.limit, settings.thisMonth], ["ghij", true, 7, 1]);
	assert.ok(![settings, db.tables].some((x) => JSON.stringify(x).includes(SITE_KEY)));
	await saveSiteApify(db.client, OTHER, { key: null });
	assert.deepEqual([(await siteApifySettings(db.client)).keyHint, (await siteApifySettings(db.client)).on], [null, false]);
});

test("how much of a month's Apify credit is left, and when new credit comes", async () => {
	const key = "apify_api_0123456789abcdefghij";
	const left = (used: number | null) => apifyCredit(key, apify(() => [], undefined, undefined, used));
	const next = new Date(Date.parse(MONTH_ENDS) + 1000).toISOString();
	assert.deepEqual([await left(1.5), await left(5.09), await left(null)], [{ left: 3.5, until: next }, { left: 0, until: next }, null]);
	assert.equal(await apifyCredit(key, async () => { throw new Error("offline"); }), null);
});

test("a profile its network does not know is told from one with nothing to read", async () => {
	const db = world();
	await addKey(db);
	answering((posts) => [...posts.filter((p) => p.ownerUsername === "JANE"), { error: "not_found", username: "Mistyped", url: "https://www.instagram.com/Mistyped" }]);
	const typed = (platform: string, handle: string, profileUrl: string) => ({ platform, handle, profileUrl });
	const got = await readPublicPosts(db.client, U, [typed("instagram", "jane", "https://www.instagram.com/jane"), typed("instagram", "mistyped", "https://www.instagram.com/mistyped"), typed("instagram", "quiet", "https://www.instagram.com/quiet"), typed("tiktok", "jane", "https://www.tiktok.com/@jane"), typed("linkedin", "jane", "https://www.linkedin.com/in/jane")]);
	assert.deepEqual([[...new Set(got.rows.map((r) => r.account_id))], got.failed.sort(), got.gone, got.empty], [["instagram:jane"], ["jane", "mistyped", "quiet"], ["instagram:mistyped"], ["instagram:quiet"]]);
	// One its network blocked this time is not read, which says nothing of the profile itself.
	answering((posts) => [...posts.filter((p) => p.ownerUsername === "JANE"), { error: "no_items", inputUrl: "https://www.instagram.com/quiet/", requestErrorMessages: ["Error: BLOCKED"] }]);
	const blocked = await readPublicPosts(db.client, U, [typed("instagram", "jane", "https://www.instagram.com/jane"), typed("instagram", "quiet", "https://www.instagram.com/quiet")]);
	assert.deepEqual([blocked.failed, blocked.gone, blocked.empty], [["quiet"], [], []]);
	// Stopped as it began with the second, whose older posts then stay as they are.
	answering((posts) => posts.slice(0, 7), ["TIMED-OUT"]);
	const cut = await readPublicPosts(db.client, U, [typed("instagram", "jane", "https://www.instagram.com/jane"), typed("instagram", "quiet", "https://www.instagram.com/quiet")]);
	assert.deepEqual([cut.rows.map((r) => r.account_id), cut.failed, cut.gone, cut.empty], [Array(4).fill("instagram:jane"), ["quiet"], [], []]);
});

test("of two industries the strong posts of both come first, and each in turn", async () => {
	const db = world();
	const of = (id: string) => ({ id, platform: "tiktok", handle: id, profile_url: `https://www.tiktok.com/@${id}`, name: id, about: "", source_url: "", industries: [], areas: ["world"], area: null, style: "", last_post_on: null });
	db.client.rpc = async (_: string, args: Record<string, unknown>) => ({ data: (JSON.stringify(args).includes("food") ? ["f1", "both"] : ["r1", "r2", "both"]).map(of), error: null });
	const seven = (id: string, top: number) => [10, 10, 10, top].map((views, i) => row(id, i + 1, { views }));
	db.tables.industry_posts = [...seven("r1", 9000), ...seven("r2", 500), ...seven("f1", 2000), ...seven("both", 400)];
	const at = (industry: string) => ({ industry, area: "world" });
	assert.deepEqual((await marketPosts(db.client, U, [at("real-estate"), at("food")])).map((p) => p.account), ["r1", "f1", "r2", "both"]);
	const mine = await postsToLearnFrom(db.client, U);
	assert.deepEqual([mine.ownPosts, mine.marketPosts.map((p) => p.account)], [[], ["r1", "r2", "both"]]);
	// With enough strong ones the others have nothing to add.
	const strong = Array.from({ length: 12 }, (_, i) => `s${i}`);
	db.client.rpc = async () => ({ data: [...strong, "weak"].map(of), error: null });
	db.tables.industry_posts = [...strong.flatMap((id) => seven(id, 5000)), ...seven("weak", 500)];
	assert.deepEqual((await marketPosts(db.client, U, [at("real-estate")])).map((p) => p.account).sort(), strong.sort());
});

const POST = "https://www.instagram.com/p/9";
const webPost = (over = {}) => ({ account: "https://www.instagram.com/jane", url: POST, text: "A tour", posted_on: "", views: "12,400", likes: "", comments: "", shares: "", ...over });

test("a number from the web needs the post's own page, and is never guessed or led elsewhere", () => {
	const [list, elsewhere, words] = ["https://www.instagram.com/explore/tags/homes", "https://evil.example/p/1", "https://www.instagram.com/p/10"];
	const got = webPosts({ posts: [
		webPost(),
		webPost({ url: elsewhere, text: "Led away" }),
		webPost({ url: list, text: "A page about many posts" }),
		webPost({ url: "https://www.instagram.com/jane", text: "The profile's" }),
		webPost({ url: words, views: "12.4K", text: "Not digits" }),
		webPost({ url: "https://www.instagram.com/p/11", text: "From memory" }),
		webPost({ account: "Jane", text: "Nobody" }),
		null,
	] }, [`${POST}/`, list, elsewhere, words, "https://www.instagram.com/jane"]);
	assert.deepEqual(got.map((p) => [p.subject, p.url, p.source_url, p.views, p.likes, p.posted_at]), [["instagram:jane", POST, POST, 12400, null, null]]);
	assert.equal(webPosts({ posts: [webPost(), webPost({ url: `${POST}/?igsh=1` })] }, [POST, `${POST}/?igsh=1`]).length, 1, "one post under two addresses");
	assert.deepEqual([webPosts({}, []), webPosts(null, [])], [[], []]);
});

test("web numbers stand in only for an account no service gave a number of", () => {
	const name = (id: string) => ({ name: id, platform: "tiktok" });
	const at = (id: string) => `https://x.example/${id}9`;
	const web = (id: string, over = {}) => row(id, 9, { via: "web", source_url: at(id), views: 900, posted_at: null, ...over });
	const measured = [5, 5, 5, 40].map((likes, i) => row("a", i + 1, { likes }));
	// "b" is read by a service that gave no numbers; "c" is old; what is said of "d" stands on another page.
	const rows = [web("a"), web("b"), web("c", { posted_at: ago(400) }), web("d", { source_url: "https://news.example/best" }), ...measured, row("b", 1, { likes: null, comments: null })];
	assert.deepEqual(bestPosts(rows, name, 6, NOW).posts.map((p) => [p.account, p.times, p.sourceUrl]), [["a", 8, ""], ["b", null, at("b")]]);
});

test("an account with nothing new shows the old posts many saw, marked as old", () => {
	const name = (id: string) => ({ name: id, platform: "youtube" });
	const rows = [row("a", 300, { views: 21929 }), row("a", 400, { views: 10180 }), row("a", 500, { views: 249 }), row("b", 250, { views: 2026 }), row("a", 350, { views: 90000, via: "web" })];
	assert.deepEqual(bestPosts(rows, name, 6, NOW).posts, []);
	assert.deepEqual(olderPosts(rows, name, 6).map((p) => [p.account, p.views, p.times, p.older]), [["a", 21929, null, true], ["b", 2026, null, true], ["a", 10180, null, true]]);
	assert.equal(olderPosts(rows, name, 2).length, 2);
});

test("one account does not fill a list with posts nobody can measure, and a post is there once", () => {
	const name = (id: string) => ({ name: id, platform: "youtube" });
	const web = (id: string, n: number, views: number | null, likes: number | null = null) => row(id, n, { via: "web", source_url: `https://x.example/${id}${n}`, views, likes, posted_at: null });
	// "few" was read, but has too few posts for a usual: those many saw are shown, by their numbers alone.
	const rows = [web("loud", 1, 6000), web("loud", 2, 5000), web("loud", 3, 4000), web("quiet", 1, 700), web("liked", 1, null, 9000), row("few", 1, { views: 2000 }), row("few", 2, { views: 40 })];
	const got = bestPosts(rows, name, 6, NOW).posts;
	assert.deepEqual(got.map((p) => [p.account, p.views ?? p.likes, p.times]), [["loud", 6000, null], ["few", 2000, null], ["quiet", 700, null], ["liked", 9000, null], ["loud", 5000, null], ["loud", 4000, null]]);
	const twice = ["https://www.tiktok.com/@a/video/1", "https://m.tiktok.com/@a/video/1/"].map((url, i) => row("a", i + 1, { via: "web", url, source_url: url, views: 900 }));
	assert.equal(bestPosts(twice, name, 6, NOW).posts.length, 1);
});

test("a profile with nothing new for three months went quiet, and how often a business posts is counted over four weeks", () => {
	const rows = [row("old", 95), row("old", 400), row("new", 10), row("told", 200, { via: "web" }), row("then", 100, { read_at: ago(100) })];
	assert.deepEqual(["old", "new", "told", "none"].map((id) => quietSince(rows, id)), [ago(95).slice(0, 10), "", "", ""]);
	assert.equal(quietSince(rows, "then"), "", "nobody looked since, so nobody knows");
	// What was posted, as it was when somebody looked; a long video is an episode, which clips can be cut from.
	const told = (of: Parameters<typeof publishedPosts>[0]) => publishedPosts(of)?.map((p) => [p.url.split("/").at(-1), Math.round(p.days), p.episode]) ?? null;
	assert.deepEqual([told(rows), told([rows[3]])], [[["old95", 95, false], ["old400", 400, false], ["new10", 10, false], ["then100", 0, false]], null]);
	assert.deepEqual(told([row("new", 3, { seconds: 480 }), row("new", 4, { seconds: 479 })]), [["new3", 3, true], ["new4", 4, false]]);
	const days = (id: string, ...each: number[]) => each.map((n) => row(id, n));
	assert.equal(paceOf([row("told", 1, { via: "web" })]), null);
	// Eight in four weeks; none in them; and one of whom only the posts of ten days were read.
	assert.deepEqual(paceOf(days("a", 1, 4, 8, 12, 15, 19, 22, 26, 40)), { posts: 2, accounts: 1 });
	assert.deepEqual(paceOf(days("b", 60, 90)), { posts: 0, accounts: 1 });
	assert.deepEqual(paceOf(days("c", 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10)), { posts: 7.5, accounts: 1 });
	assert.deepEqual(paceOf([...days("a", 1, 4, 8, 12, 15, 19, 22, 26, 40), ...days("b", 60, 90)]), { posts: 1, accounts: 2 });
});

test("what the web says of their posts is theirs alone, replaced by the next, and hidden once Apify has read the account", async () => {
	const db = world();
	const [older, strangers] = ["https://www.instagram.com/p/8", "https://www.instagram.com/p/7"];
	const found = (over = {}) => webPosts({ posts: [webPost(over), webPost({ account: "https://www.instagram.com/stranger", url: strangers })] }, [POST, older, strangers]);
	await keepWebPosts(db.client, U, found({ url: older }));
	await keepWebPosts(db.client, U, found());
	assert.deepEqual(db.tables.own_posts.map((p) => [p.user_id, p.account_id, p.url]), [[U, "s1", "https://www.instagram.com/p/9"]]);
	assert.deepEqual((await postNumbers(db.client, U)).own.posts.map((p) => [p.account, p.times, p.views]), [["My instagram", null, 12400]]);
	assert.equal(db.tables.industry_posts?.length ?? 0, 0);
	await addKey(db);
	await readOwnPosts(db.client, U);
	assert.deepEqual((await postNumbers(db.client, U)).own.posts.map((p) => p.times), [8]);
});

test("how a video is built is said in the plan's language, and before there is a plan in the page's", async () => {
	const db = world();
	db.tables.industry_posts = [10, 10, 10, 9000].map((views, i) => row("a1", i + 1, { views, built: { opening: "Price first", story: "Three rooms", ask: "" } }));
	const said = async (language?: string) => (await postNumbers(db.client, U, language)).market.posts.map((p) => p.built?.opening);
	assert.deepEqual([await said("English"), await said("Spanish"), await said()], [["Price first"], [undefined], ["Price first"]]);
	const { url } = db.tables.industry_posts[3] as { url: string };
	db.tables.content_plans = [{ user_id: U, study: { language: "Spanish", kinds: [], of: {}, built: { [url]: { opening: "Primero el precio", story: "Tres cuartos", ask: "" } } } }];
	assert.deepEqual(await said("English"), ["Primero el precio"]);
});

test("a web number does not stop an industry account from being read with Apify", async () => {
	const db = world();
	db.tables.industry_posts = [["a2", 700], ["a1", 500]].map(([id, views]) => row(String(id), 1, { via: "web", views, source_url: `https://x.example/${id}1` }));
	const before = await postNumbers(db.client, U);
	assert.deepEqual([before.market.posts.map((p) => p.account), before.market.needApify], [["x", "nychomes"], 1]);
	await addKey(db);
	await readMarketPosts(db.client, U);
	assert.deepEqual((await postNumbers(db.client, U)).market.posts.map((p) => [p.account, p.times]), [["nychomes", 8], ["x", null]]);
});

test("accounts never read come first, the person's own area and the last found before the others; one read this week waits", () => {
	const a = (id: string, foundAt: string, readAt = "", platform = "instagram", home = true, usualViews: number | null = null) => ({ id, platform, foundAt, readAt, home, usualViews, picked: id.startsWith("picked") });
	const all = [a("read, watched by few", ago(30), ago(9), "tiktok", true, 40), a("read long ago", ago(30), ago(8)), a("read", ago(30), ago(2)), a("old", ago(30)), a("new", ago(1)), a("unreadable", ago(0), "", "threads"), a("next town", ago(0), "", "instagram", false)];
	assert.deepEqual(readNext(all, NOW).map((x) => x.id), ["new", "old", "next town", "read long ago", "read, watched by few"]);
	// Those the site's owner named are read first; of the ones due again they and the others take turns.
	const picked = [a("picked, small", ago(40), ago(9), "tiktok", true, 40), a("picked", ago(40), ago(8)), a("picked, new", ago(40), "", "youtube", false)];
	assert.deepEqual(readNext([...all, ...picked], NOW).map((x) => x.id), ["picked, new", "new", "old", "next town", "picked", "read long ago", "picked, small", "read, watched by few"]);
	assert.equal(readNext(Array.from({ length: 12 }, (_, i) => a(`${i}`, ago(i))), NOW).length, 8);
});

test("an account Apify finds nothing for does not take a place again this week; a failed run counts for none", async () => {
	const db = world();
	await addKey(db);
	const accounts = [...Array.from({ length: 9 }, (_, i) => ["instagram", `m${i}`]), ["tiktok", "t"]].map(([platform, id]) => ({ id, platform, handle: id, profile_url: platform === "tiktok" ? `https://www.tiktok.com/@${id}` : `https://www.instagram.com/${id}`, name: id, about: "", source_url: "", industries: [], areas: ["world"], area: null, style: "", last_post_on: null }));
	db.client.rpc = async () => ({ data: accounts, error: null });
	// The TikTok one was found last, and the higher the number the later the others were.
	db.tables.industry_accounts = accounts.map((x, i) => ({ id: x.id, last_post_on: null, posts_read_at: null, found_at: ago(20 - i) }));
	const read = () => db.tables.industry_accounts.filter((x) => x.posts_read_at).map((x) => x.id);
	// One that ran out of time had not come to M8, and had one post of M7: both are due again.
	answering((posts) => [...posts.filter((p) => p.ownerUsername < "M7"), ...posts.filter((p) => p.ownerUsername === "M7").slice(0, 1)], ["TIMED-OUT"]);
	assert.deepEqual((await readMarketPosts(db.client, U)).sort(), ["m7", "m8", "t"]);
	assert.deepEqual(read(), ["m2", "m3", "m4", "m5", "m6"]);
	answering((posts) => posts.filter((p) => p.ownerUsername !== "M8"));
	assert.deepEqual((await readMarketPosts(db.client, U)).sort(), ["m8", "t"]);
	assert.deepEqual(read(), ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"]);
	runs = [];
	assert.deepEqual(await readMarketPosts(db.client, U), ["t"]);
	assert.deepEqual(runs.flatMap((r) => r.directUrls ?? []), []);
});
