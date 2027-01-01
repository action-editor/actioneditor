/**
 * What works in an industry: its most watched posts, searched for once a week for everyone in it and an
 * area; how the best videos are built, in words that are not theirs; and which kinds of post work. The
 * shapes are those Apify answered with on 2026-12-30, the names and numbers made up.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { WebQuestion } from "../integrations/anthropic";
import { readApifyWords, searchApify } from "../integrations/apify";
import { searchMarket } from "../lib/business/market-search";
import { repeats, studyVideos } from "../lib/business/market-videos";
import { type KindScore, kindsTell, type RankedPost, type Study, studied, timesTold } from "../lib/business/plan";
import { kindsTold } from "../lib/business/plan-store";
import { marketPosts, marketWork, samplePosts, searchedCost, usualOf } from "../lib/business/post-numbers";
import { scoreKinds, studyPosts } from "../lib/business/study";
import { saveProviderConnection } from "../lib/credentials/provider-credentials";
import { apify, type RunInput } from "./helpers/fake-apify";
import { fakeTables } from "./helpers/fake-tables";

process.env.CREDENTIALS_KEY = "test-credentials-key";
const U = "00000000-0000-4000-8000-000000000001";
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const BAKERY = { industry: "bakery", area: "world" };

const onYouTube = (id: string, channel: string, viewCount: number, input: string) => ({ type: "video", id, url: `https://www.youtube.com/watch?v=${id}&t=12s`, title: `Title ${id}`, date: ago(5), viewCount, likes: 5, commentsCount: 1, channelName: channel.toUpperCase(), channelUrl: `https://www.youtube.com/@${channel}`, numberOfSubscribers: 900, input });
const onTikTok = (id: string, name: string, playCount: number, searchQuery: string, more = {}) => ({ id, webVideoUrl: `https://www.tiktok.com/@${name}/video/${id}`, text: `Clip ${id}`, createTimeISO: ago(4), playCount, diggCount: 9, commentCount: 2, shareCount: 1, searchQuery, authorMeta: { name, profileUrl: `https://www.tiktok.com/@${name}`, nickName: name.toUpperCase(), fans: 70, signature: "I bake" }, ...more });

const realFetch = globalThis.fetch;
let runs: Array<{ url: string; input: RunInput }> = [];
let found: { youtube: unknown[]; tiktok: unknown[] };
beforeEach(() => {
	runs = [];
	found = { youtube: [], tiktok: [] };
	globalThis.fetch = apify((input, url) => {
		runs.push({ url, input });
		return url.includes("youtube") ? found.youtube : found.tiktok;
	});
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const account = (id: string, platform: string, handle: string, industries = ["bakery"]) => ({ id, platform, handle, profile_url: `https://www.${platform}.com/@${handle}`, name: handle, about: "Cakes", source_url: "", industries, areas: ["world"], area: null, style: "", last_post_on: null, usual_views: null, found_at: ago(20), posts_read_at: null });
function world(accounts = [account("a1", "youtube", "known")]) {
	const db = fakeTables({
		site_industries: [{ id: "bakery", label: "Bakery" }, { id: "catering", label: "Catering" }],
		places: [],
		industry_accounts: accounts,
		industry_posts: [],
		industry_findings: [],
		industry_searches: [],
		industry_post_searches: [],
		content_watch: [],
	});
	db.client.rpc = async (name: string, { p_industry }: { p_industry: string }) => ({ data: name === "industry_accounts_in" ? db.tables.industry_accounts.filter((a) => (a.industries as string[]).includes(p_industry)) : [], error: null });
	return db;
}
const addKey = (db: ReturnType<typeof world>) => saveProviderConnection(db.client, U, "apify", { apiKey: "apify_api_0123456789abcdefghij" }, { accountId: "z" });

/** Claude, with these answers one after another. */
function claude(...answers: unknown[]) {
	const asked: string[] = [];
	const ask = async ({ system, prompt }: WebQuestion) => {
		asked.push(`${system}\n${prompt}`);
		if (!answers.length) throw new Error("asked once too often");
		const json = answers.shift();
		if (json instanceof Error) throw json;
		return { json, seen: [], opened: [], said: new Map() };
	};
	return { ask, asked };
}

test("a search asks for the most watched of the last month, and says who made them", async () => {
	const phrases = ["cake prices", "wedding cakes"];
	const search = (platform: string, items: unknown[]) => searchApify("apify_api_x", platform, phrases, apify((input, url) => (runs.push({ url, input }), items)));
	const tube = await search("youtube", [onYouTube("v1", "ana", 5000, "cake prices"), { url: "https://www.youtube.com/results?search_query=x", error: "NO_VIDEOS", input: "wedding cakes" }]);
	assert.deepEqual(tube.map((f) => [f.phrase, f.maker.url, f.maker.followers, f.post.url, f.post.views]), [["cake prices", "https://www.youtube.com/@ana", 900, "https://www.youtube.com/watch?v=v1", 5000]]);
	// Its search says nothing of who made a video; the text under it does, at its start or at its end.
	const [short, long] = await search("youtube", [{ ...onYouTube("v2", "bea", 5000, "cake prices"), text: "Cakes to order.\n\nI am Bea, a baker." }, { ...onYouTube("v3", "cal", 5000, "cake prices"), text: `Prices ${"cake ".repeat(300)}Cal bakes here` }]);
	assert.deepEqual([tube[0].maker.about, short.maker.about, long.maker.about.length < 620, long.maker.about.startsWith("Prices cake"), long.maker.about.endsWith("cake Cal bakes here")], ["", "Cakes to order. I am Bea, a baker.", true, true, true]);
	// TikTok's search writes some characters out as their codes.
	const [clip] = await search("tiktok", [onTikTok("7", "ben", 800, "wedding cakes", { text: "It\\u2019s cake" })]);
	assert.deepEqual([clip.post.text, clip.maker.about, clip.post.views], ["It’s cake", "I bake", 800]);
	const [{ url, input }, , tok] = runs;
	assert.match(url, /\/acts\/streamers~youtube-scraper\/runs\?timeout=\d+$/);
	assert.deepEqual(input, { searchQueries: phrases, sortingOrder: "views", dateFilter: "month", maxResults: 5, maxResultsShorts: 0 });
	assert.deepEqual(tok.input, { searchQueries: phrases, searchSection: "/video", videoSearchSorting: "MOST_LIKED", videoSearchDateFilter: "PAST_MONTH", resultsPerPage: 5 });
});

const PHRASES = { phrases: ["Cake prices", "wedding  cakes", "cake prices"] };
const seller = (id: string) => ({ id, about: "Bakes to order", style: "Shows the price first", city: "", state: "", country: "" });

test("who sells the same is kept with their videos for everyone, others only as a kind of video, and the business itself not at all", async () => {
	const db = world();
	await addKey(db);
	found = {
		youtube: [onYouTube("n", "news", 90_000, "cake prices"), onYouTube("o", "mine", 7000, "cake prices"), onYouTube("a", "ana", 5000, "wedding cakes"), onYouTube("k", "known", 4000, "cake prices"), onYouTube("s", "small", 200, "cake prices")],
		tiktok: [onTikTok("b", "ben", 3000, "cake prices")],
	};
	const { ask, asked } = claude(PHRASES, { sellers: [seller("2"), seller("3"), seller("9")], kinds: [{ video: "1", what: "A shop opens its first orders of the day.", format: "pov" }, { video: "77", what: "Made up", format: "" }] });
	await searchMarket(db.client, U, [BAKERY], ["https://www.youtube.com/@mine"], ask);
	assert.deepEqual(runs.map((r) => r.input.searchQueries), [["cake prices", "wedding cakes"], ["cake prices", "wedding cakes"]]);
	assert.deepEqual(db.tables.industry_accounts.map((a) => [a.handle, a.industries, a.areas]), ["known", "ana", "ben"].map((handle) => [handle, ["bakery"], ["world"]]));
	assert.deepEqual(db.tables.industry_accounts.slice(1).map((a) => [a.name, a.style, a.last_post_on]), [["ANA", "Shows the price first", ago(5).slice(0, 10)], ["BEN", "Shows the price first", ago(4).slice(0, 10)]]);
	assert.deepEqual(db.tables.industry_posts.map((p) => [p.url, p.views, p.via]), [["https://www.youtube.com/watch?v=k", 4000, "apify"], ["https://www.youtube.com/watch?v=a", 5000, "apify"], ["https://www.tiktok.com/@ben/video/b", 3000, "apify"]]);
	assert.deepEqual(db.tables.industry_findings.map((f) => [f.what, f.format, f.source_url]), [["A shop opens its first orders of the day.", "pov", "https://www.youtube.com/watch?v=n"]]);
	// Accounts known already are not asked about, nor one with few views; the business is not told of.
	assert.ok(asked.length === 2 && asked[1].includes("ANA") && !["KNOWN", "SMALL", "MINE", "mine", U].some((word) => asked.join().includes(word)));
});

test("the networks take turns, so the bigger numbers of one do not leave the sellers of another out", async () => {
	const db = world([]);
	await addKey(db);
	const loud = Array.from({ length: 50 }, (_, i) => onTikTok(`t${i}`, `tok${i}`, 900_000 - i, "cake prices"));
	found = { youtube: [onYouTube("y1", "ana", 6000, "cake prices"), onYouTube("y2", "ben", 5000, "wedding cakes"), onYouTube("y3", "ana", 4000, "wedding cakes")].map((v) => ({ ...v, text: `${v.channelName} bakes in town` })), tiktok: loud };
	const all = claude(PHRASES, { sellers: Array.from({ length: 40 }, (_, i) => seller(`${i + 1}`)), kinds: [] });
	await searchMarket(db.client, U, [BAKERY], [], all.ask);
	const [accounts, videos] = all.asked[1].split("Videos (number");
	assert.match(accounts, /1: ANA, YouTube, 900 followers; "ANA bakes in town"\n2: TOK0, TikTok, 70 followers; "I bake"\n3: BEN, YouTube/);
	// All that was found of an account it is told of, also what fewer watched.
	assert.deepEqual([accounts.includes("\n40: "), accounts.includes("\n41: "), videos.includes("Title y3")], [true, false, true]);
	assert.deepEqual(db.tables.industry_accounts.map((a) => a.handle), ["ana", "tok0", "ben", "tok1", "tok2", "tok3", "tok4", "tok5"]);
	assert.deepEqual(db.tables.industry_posts.filter((p) => String(p.url).includes("youtube")).map((p) => p.views), [6000, 4000, 5000]);
});

test("a market is searched once a week, whoever asks, and again at once when it did not work", async () => {
	const db = world();
	const none = claude();
	await searchMarket(db.client, U, [BAKERY], [], none.ask);
	assert.deepEqual([none.asked.length, db.tables.industry_post_searches.length], [0, 0], "nothing without a key");
	await addKey(db);
	// It has nothing to sort when nothing was found.
	await searchMarket(db.client, U, [BAKERY], [], claude(PHRASES).ask);
	assert.equal(runs.length, 2);
	await searchMarket(db.client, U, [BAKERY], [], none.ask);
	assert.deepEqual([runs.length, none.asked.length], [2, 0]);
	const [row] = db.tables.industry_post_searches;
	const last = ago(7);
	row.finished_at = last;
	await assert.rejects(searchMarket(db.client, U, [BAKERY], [], claude(new Error("down")).ask), /down/);
	assert.equal(row.finished_at, last);
	await assert.rejects(searchMarket(db.client, U, [BAKERY, { industry: "catering", area: "world" }], [], claude({ phrases: [] }, { phrases: [] }).ask), /no phrases/);
	assert.deepEqual(db.tables.industry_post_searches.map((r) => r.industry), ["bakery"], "one that was never done leaves no trace");
	globalThis.fetch = apify(() => new Response("{}", { status: 402 }));
	await assert.rejects(searchMarket(db.client, U, [BAKERY], [], claude(PHRASES).ask), /no platform/);
	assert.equal(row.finished_at, last);
});

test("two industries are searched in one run a platform, and each keeps what its own searches found", async () => {
	const db = world([]);
	await addKey(db);
	found.youtube = [onYouTube("a", "ana", 5000, "cakes"), onYouTube("c", "cem", 6000, "party food")];
	const none = { sellers: [], kinds: [] };
	const { ask, asked } = claude({ phrases: ["cakes"] }, { phrases: ["party food"] }, none, none);
	await searchMarket(db.client, U, [BAKERY, { industry: "catering", area: "world" }], [], ask);
	assert.deepEqual(runs.map((r) => r.input.searchQueries), [["cakes", "party food"], ["cakes", "party food"]]);
	assert.deepEqual(asked.slice(2).map((q) => [q.includes("ANA"), q.includes("CEM")]), [[true, false], [false, true]]);
	assert.ok(asked[0].includes("phrases: 3 searches"));
});

test("what there is to pay for: a search while none was made this week, then the accounts that are due", async () => {
	const db = world();
	const work = (searchable = true, wheres = [BAKERY]) => marketWork(db.client, U, wheres, searchable);
	assert.deepEqual(await work(), { search: true, accounts: 1, usd: searchedCost(1) });
	assert.ok(searchedCost(1) < 1 && searchedCost(2) > searchedCost(1));
	const without = await work(false);
	assert.deepEqual([without.search, without.accounts, without.usd > 0 && without.usd < 0.1], [false, 1, true]);
	db.tables.industry_post_searches = [{ ...BAKERY, finished_at: ago(1) }];
	assert.equal((await work()).search, false);
	db.tables.industry_accounts[0].posts_read_at = ago(1);
	assert.deepEqual(await work(), { search: false, accounts: 0, usd: 0 });
	assert.deepEqual(await work(true, [{ industry: "", area: "world" }]), { search: false, accounts: 0, usd: 0 });
});

const FILE = "https://api.apify.com/v2/key-value-stores/s1/records/en.vtt";
test("the words of a video: English where there are several, from a file only when Apify keeps it", async () => {
	const hear = (platform: string, items: unknown[], says?: string[]) =>
		readApifyWords("apify_api_x", platform, ["1", "2"].map((id) => ({ id, url: `https://v.example/${id}` })), apify((input, url) => (runs.push({ url, input }), items), says, { [FILE]: "WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nThree cakes\n\n00:00:02.000 --> 00:00:04.000\nunder fifty\n" })).then((said) => [...said]);
	assert.deepEqual(await hear("youtube", [{ id: "1", subtitles: [{ language: "es", plaintext: "Hola" }, { language: "en-US", plaintext: "Hello\nthere" }] }]), [["1", "Hello there"], ["2", ""]]);
	const linked = (id: string, ...links: Array<[string, string]>) => ({ id, videoMeta: { subtitleLinks: links.map(([language, downloadLink]) => ({ language, downloadLink })) } });
	assert.deepEqual(await hear("tiktok", [linked("1", ["spa-ES", "https://elsewhere.example/es"], ["eng-US", FILE]), linked("2", ["eng-US", "https://elsewhere.example/en"])]), [["1", "Three cakes under fifty"], ["2", ""]]);
	// Stopped before it came to the second, which may well say something.
	assert.deepEqual(await hear("instagram", [{ id: "1", transcript: `Hi ${"cake ".repeat(1500)}Call me` }], ["TIMED-OUT"]).then(([[id, said], ...rest]) => [id, said.length < 5100, said.startsWith("Hi cake"), said.endsWith("Call me"), rest]), ["1", true, true, true, []]);
	assert.match(runs[2].url, /instagram-reel-scraper\/runs\?.*maxTotalChargeUsd=0\.\d+/);
	assert.deepEqual(await hear("facebook", []), []);
});

test("six words in a row of theirs are theirs, however they are written", () => {
	const said = "So here is what nine hundred dollars buys you. In this town!";
	assert.deepEqual(["It opens with: What NINE hundred dollars, buys you", "Says what nine hundred dollars gets", ""].map((l) => repeats(l, said)), [true, false, false]);
});

const post = (account_id: string, i: number, views: number) => ({ account_id, post_id: `${account_id}-${i}`, url: `https://www.tiktok.com/@${account_id}/video/${i}`, text: `Clip ${i}`, posted_at: ago(i + 1), views, likes: null, comments: null, shares: null, via: "apify", read_at: ago(0), built: null, built_at: null });

test("the best videos are heard once for everyone, and only how they are built is kept", async () => {
	const makers = Array.from({ length: 7 }, (_, i) => `m${i}`);
	const db = world(makers.map((id) => account(id, "tiktok", id)));
	db.tables.industry_posts = makers.flatMap((id, n) => [100, 100, 100, 9000 - 1000 * n].map((views, i) => post(id, i, views)));
	const none = claude();
	await studyVideos(db.client, U, [BAKERY], none.ask);
	assert.deepEqual([runs.length, none.asked.length], [0, 0], "nothing without a key");
	await addKey(db);
	const said = "Come and see what I took out of the oven at four this morning";
	const files = Object.fromEntries(makers.map((id) => [`https://api.apify.com/v2/key-value-stores/s1/records/${id}`, `WEBVTT\n\n${id === "m2" ? "" : said}`]));
	let urls: string[] = [];
	globalThis.fetch = apify((input) => {
		urls = input.postURLs as string[];
		return urls.map((url) => ({ id: `${url.match(/@(\w+)/)?.[1]}-3`, videoMeta: { subtitleLinks: [{ language: "eng-US", downloadLink: `https://api.apify.com/v2/key-value-stores/s1/records/${url.match(/@(\w+)/)?.[1]}` }] } }));
	}, undefined, files);
	const build = (video: string, opening: string) => ({ video, opening, story: "Three loaves, the best one last", ask: "Come by today" });
	const first = claude({ built: [build("1", "Starts with the time of day"), build("2", `Says: "${said}"`), build("3", ""), build("9", "Nobody")] });
	await studyVideos(db.client, U, [BAKERY], first.ask);
	assert.deepEqual([urls.length, first.asked.length], [5, 1]);
	assert.ok(first.asked[0].includes(said) && !first.asked[0].includes(U));
	const kept = db.tables.industry_posts.filter((p) => p.built_at);
	assert.deepEqual(kept.map((p) => [p.account_id, (p.built as { opening: string } | null)?.opening]), [["m0", "Starts with the time of day"], ["m1", undefined], ["m2", undefined], ["m3", undefined], ["m4", undefined]]);
	assert.ok(!JSON.stringify(db.tables).includes("oven"), "what was said is kept nowhere");
	assert.deepEqual((await marketPosts(db.client, U, [BAKERY]))[0].built, { opening: "Starts with the time of day", story: "Three loaves, the best one last", ask: "Come by today" });
	// One that turned out to say nothing makes room for the next; none is paid for twice.
	await studyVideos(db.client, U, [BAKERY], claude({ built: [] }).ask);
	assert.deepEqual(urls.map((u) => u.match(/@(\w+)/)?.[1]), ["m5", "m6"]);
	urls = [];
	await studyVideos(db.client, U, [BAKERY], none.ask);
	assert.deepEqual([urls, none.asked.length], [[], 0]);
});

const ranked = (url: string, times: number | null, more: Partial<RankedPost> = {}): RankedPost => ({ accountId: "a", account: "A", platform: "tiktok", url, text: `Clip ${url}`, postedAt: ago(1), views: 1_234_567, likes: null, comments: null, shares: null, times, sourceUrl: "", ...more });
/** Posts of one kind, and what each got. */
const kind = (name: string, times: number[]) => ({ posts: times.map((t, i) => ranked(`${name}${i}`, t)), of: Object.fromEntries(times.map((_, i) => [`${name}${i}`, name.trim()])) });

test("a kind counts from five posts on; the best is to be made more, the worst less, and the market's best tried", () => {
	const own = [kind("Tour", [1, 2, 3, 4, 50]), kind("Story", [0.1, 0.2, 0.5, 0.6, 9]), kind("Prices", [9, 9, 9, 9])];
	const market = [kind("Prices ", [2, 2, 2.4, 3, 3]), kind("News", [8, 8, 8, 8]), kind("Tour ", [1, 1, 1, 1, 1])];
	const of = Object.assign({}, ...[...own, ...market].map((k) => k.of));
	const posts = (kinds: typeof own) => kinds.flatMap((k) => k.posts);
	assert.deepEqual(scoreKinds(of, posts(own), posts(market)), [
		{ name: "Tour", own: { posts: 5, times: 3 }, market: { posts: 5, times: 1 }, next: "more" },
		{ name: "Story", own: { posts: 5, times: 0.5 }, market: null, next: "less" },
		{ name: "Prices", own: null, market: { posts: 5, times: 2.4 }, next: "try" },
	]);
	// With one kind of theirs there is nothing to compare it with, and one close to the usual is nothing to make more of or fewer.
	assert.deepEqual(scoreKinds(own[0].of, own[0].posts, []).map((k) => k.next), [undefined]);
	const next = (well: number, badly: number, others: number) => {
		const all = [kind("One", Array(5).fill(well)), kind("Two", Array(5).fill(badly)), kind("Three", Array(5).fill(others))];
		return scoreKinds(Object.assign({}, ...all.map((k) => k.of)), posts(all.slice(0, 2)), all[2].posts).map((k) => k.next);
	};
	assert.deepEqual([next(1.1, 0.9, 1.1), next(1.2, 0.8, 1.2)], [[undefined, undefined, undefined], ["more", "less", "try"]]);
});

test("kinds of post are spoken of only where one stands out, and only as far as it does", () => {
	const scored = (name: string, own: number | null, market: number | null, next?: KindScore["next"]): KindScore => ({ name, own: own === null ? null : { posts: 5, times: own }, market: market === null ? null : { posts: 5, times: market }, next });
	const told = (...kinds: KindScore[]) => kindsTold(kinds, () => []);
	const [flat, dull] = [scored("Tour", 1, null), scored("News", null, 1.1)];
	assert.deepEqual([kindsTell([]), kindsTell([flat, dull]), told(flat, dull)], [false, false, ""], "each about its usual teaches nothing");
	assert.deepEqual([kindsTell([scored("Tour", 1, 1.2)]), kindsTell([scored("Tour", 0.5, null, "less")])], [true, true]);
	const all = told(scored("Tour", 12.3, null, "more"), scored("News", 0.5, null, "less"), scored("Prices", null, 2, "try"));
	assert.match(all, /- Tour: theirs 12x, 5 posts \(their best\)\n- News: theirs 0\.5x/);
	assert.match(all, /which kind does best for them\. .*Make at least two ideas of their best kind, one of the kind to try, none of their weakest\.$/s);
	// What is not there is not asked for.
	const others = told(flat, scored("Prices", null, 2, "try"));
	assert.ok(/does best for others in this industry/.test(others) && others.endsWith("Make one of the kind to try."), others);
	const weak = told(flat, scored("News", 0.5, null, "less"));
	assert.ok(/the summary says nothing of kinds of post/.test(weak) && weak.endsWith("Make none of their weakest."), weak);
	assert.deepEqual([0.8, 9.9, 10, 12.3, 12.5].map(timesTold), [0.8, 9.9, 10, 12, 13]);
});

test("Claude says of what kind a post is without being told how it did, and the names stay from one study to the next", async () => {
	const own = kind("Tour", [1, 2, 3, 4, 5]).posts;
	const market = kind("Prices", [2, 2, 2, 2, 2]).posts;
	const answer = { kinds: [{ name: "A tour", posts: ["1", "2", "3", "4", "5", "99"] }, { name: "Prices said first", posts: ["5", "6", "7", "8", "9", "10"] }], built: [] };
	const first = claude(answer);
	const got = await studyPosts(first.ask, { trades: ["Bakery"], own, market, best: [], language: "English", before: null });
	assert.deepEqual(got?.kinds, [{ name: "A tour", own: { posts: 5, times: 3 }, market: null }, { name: "Prices said first", own: null, market: { posts: 5, times: 2 }, next: "try" }]);
	assert.deepEqual([got?.of.Tour4, Object.keys(got?.of ?? {}).length], ["A tour", 10]);
	assert.ok(first.asked[0].includes("who sell this, or say they do: Bakery (") && first.asked[0].includes('1: tiktok, "Clip Tour0"') && !/1234567|\dx|used before|named before/.test(first.asked[0]));
	const again = claude(answer, answer);
	await studyPosts(again.ask, { trades: ["Bakery"], own, market, best: [], language: "English", before: got });
	await studyPosts(again.ask, { trades: ["Bakery"], own, market, best: [], language: "Spanish", before: got });
	assert.deepEqual(again.asked.map((q) => q.includes('Kinds named before; where one fits, use its name again exactly as it is here: "A tour", "Prices said first"')), [true, false]);
	assert.equal(await studyPosts(claude().ask, { trades: ["Bakery"], own: own.slice(0, 4), market: [], best: [], language: "English", before: null }), null, "too few to ask about");
});

test("how a video is built is told in the language of the plan, and only there", async () => {
	const built = { opening: "Starts with the price", story: "Three cakes", ask: "" };
	const best = [ranked("none", 3), ranked("v", 9, { built })];
	const { ask, asked } = claude({ kinds: [], built: [{ video: "1", opening: "Empieza con el precio", story: "Tres pasteles", ask: "" }, { video: "2", opening: "x", story: "x", ask: "" }] });
	const spanish = (await studyPosts(ask, { trades: ["Bakery"], own: [], market: [], best, language: "Spanish", before: null })) as Study;
	assert.ok(asked[0].includes('1: {"opening":"Starts with the price"'));
	const [none, english] = [[undefined, undefined], [undefined, "Starts with the price"]];
	const shown = (study: Study | null, language: string) => studied(best, study, language).map((p) => p.built?.opening);
	assert.deepEqual([shown(spanish, "Spanish"), shown({ ...spanish, language: "English" }, "English"), shown(null, "English")], [[undefined, "Empieza con el precio"], english, english]);
	// Among words of another language, only what is English already can be shown.
	assert.deepEqual([shown(spanish, "French"), shown(spanish, "English"), shown(null, "French")], [none, english, none]);
	const kinds = (language: string) => studied(best, { ...spanish, of: { v: "Precios" } }, language).map((p) => p.kind);
	assert.deepEqual([kinds("Spanish"), kinds("English")], [[undefined, "Precios"], none]);
});

test("a study looks at the newest posts of each account in turn, those that did badly too", () => {
	const rows = [...[5, 400, 100, 100, 100].map((views, i) => post("a", i, views)), ...[10, 10, 10, 10].map((views, i) => post("b", i, views)), { ...post("a", 9, 7), via: "web" }, ...[1, 2, 3].map((i) => post("few", i, 9)), post("a", 300, 9)];
	const got = samplePosts(rows, (id) => ({ name: id, platform: "tiktok" }), 5, NOW);
	assert.deepEqual(got.map((p) => [p.account, p.views, p.times]), [["a", 5, 0.1], ["b", 10, 1], ["a", 400, 4], ["b", 10, 1], ["a", 100, 1]]);
	const seen = (...views: Array<number | null>) => views.map((v, i) => ({ views: v, postedAt: ago(i) }));
	assert.deepEqual([usualOf(seen(10, 20, 30, 41), NOW), usualOf(seen(10, 20, 30, null), NOW), usualOf([...seen(10, 20, 30), { views: 9, postedAt: ago(200) }], NOW)], [25, null, null]);
});
