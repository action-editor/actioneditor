/**
 * RSS feeds and websites on a pipeline kept in this browser
 * (lib/local-web-sources): read by the tab, never by a server of ours.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
	checkDueLocalFeeds,
	checkLocalFeed,
	createLocalFeed,
	createLocalSite,
	deleteLocalFeed,
	deleteLocalWebSourcesOf,
	listLocalFeedItems,
	listLocalFeeds,
	listLocalSitePages,
	listLocalSites,
	type LocalWebDeps,
	memoryWebStore,
	readLocalFeedItem,
	readLocalSitePage,
	resolveLocalPageUrls,
	updateLocalFeed,
} from "../lib/local-web-sources/core";
import { answerLocalSourcesRequest, isLocalSourcesRequest } from "../lib/local-web-sources/router";
import { TAB_CANNOT_READ, type TabFetchResult } from "../lib/rss/tab-fetch";
import { sha256Hex } from "../lib/util/sha256-hex";
import { accountPipelineBody } from "../packages/actioneditor-editor/services/local-pipelines";

const PIPE = "lpipe_test";

function feedXml(items: Array<{ title: string; date: string; enclosure?: string; body?: string }>): string {
	return `<?xml version="1.0"?><rss version="2.0"><channel><title>Test Feed</title>${items
		.map(
			(i) =>
				`<item><title>${i.title}</title><link>https://feeds.example.com/${encodeURIComponent(i.title)}</link><pubDate>${i.date}</pubDate>${
					i.enclosure ? `<enclosure url="${i.enclosure}" type="audio/mpeg"/>` : ""
				}<description>${i.body ?? `Body of ${i.title}`}</description></item>`,
		)
		.join("")}</channel></rss>`;
}

/** A world of pages by address, and a record of what was asked for. */
function world(pages: Record<string, TabFetchResult | string>) {
	const asked: Array<{ url: string; etag?: string | null; lastModified?: string | null; maxBytes?: number }> = [];
	let n = 0;
	let clock = Date.parse("2026-11-20T12:00:00Z");
	const deps: LocalWebDeps = {
		store: memoryWebStore(),
		fetchDoc: async (url, opts) => {
			asked.push({ url, etag: opts?.etag, lastModified: opts?.lastModified, maxBytes: opts?.maxBytes });
			const hit = pages[url];
			if (hit === undefined) return { ok: false, error: TAB_CANNOT_READ };
			return typeof hit === "string" ? { ok: true, status: 200, body: hit, contentType: hit.startsWith("<?xml") ? "text/xml" : "text/html" } : hit;
		},
		now: () => new Date(clock),
		newId: (prefix) => `${prefix}${++n}`,
	};
	return { deps, asked, pages, advance: (ms: number) => (clock += ms) };
}

test("sha256Hex gives Node's answer, so a feed item's id is the same in the tab and on the server", () => {
	for (const text of ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "a".repeat(200), "héllo — 日本語 🎬", "https://x.example/a|2026-11-20T00:00:00.000Z|Title"]) {
		assert.equal(sha256Hex(text), createHash("sha256").update(text).digest("hex"), JSON.stringify(text.slice(0, 20)));
	}
});

test("a feed's first read keeps the newest items up to the history limit and marks the rest as history", async () => {
	const url = "https://feeds.example.com/rss";
	const w = world({
		[url]: feedXml([
			{ title: "Old", date: "Mon, 16 Nov 2026 10:00:00 GMT" },
			{ title: "Newest", date: "Thu, 19 Nov 2026 10:00:00 GMT", enclosure: "https://cdn.example.com/ep3.mp3" },
			{ title: "Middle", date: "Tue, 17 Nov 2026 10:00:00 GMT" },
		]),
	});
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url, historyLimit: 2, cadence: "daily", timeSlots: ["09:00"], timezone: "UTC" });
	assert.equal(made.error, null);
	assert.equal(made.via, "browser");
	assert.equal(made.feed.title, "Test Feed");
	assert.equal(made.feed.lastFetchVia, "browser");
	assert.deepEqual({ discovered: made.check?.discovered, imported: made.check?.imported }, { discovered: 3, imported: 2 });

	const items = await listLocalFeedItems(w.deps, made.feed.id);
	assert.deepEqual(
		items.map((i) => [i.title, i.status]),
		[
			["Newest", "ingested"],
			["Middle", "ingested"],
			["Old", "skipped_history"],
		],
	);
	// The media is the site's own file; nothing was copied.
	assert.equal(items[0].hostedUrl, "https://cdn.example.com/ep3.mp3");
	assert.equal(items[0].hasText, true);
	assert.equal(items[1].hostedUrl, null, "an article's link is not a media file");
	assert.equal(items[2].hostedUrl, null);
	assert.equal(items[2].hasText, false, "history is not offered as a source");
	const full = await readLocalFeedItem(w.deps, made.feed.id, items[0].id);
	assert.equal(full.bodyText, "Body of Newest");

	const [listed] = await listLocalFeeds(w.deps, PIPE);
	assert.equal(listed.itemCount, 3);
	assert.ok(listed.nextDueAt && Date.parse(listed.nextDueAt) > w.deps.now!().getTime(), "the next check is in the future");
});

test("a later read keeps only what was published since, and sends the validators it holds", async () => {
	const url = "https://feeds.example.com/rss";
	const w = world({ [url]: { ok: true, status: 200, body: feedXml([{ title: "One", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]), etag: '"v1"', contentType: "text/xml" } });
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url, historyLimit: 5, timezone: "UTC" });

	w.pages[url] = {
		ok: true,
		status: 200,
		body: feedXml([
			{ title: "Two", date: "Fri, 20 Nov 2026 11:00:00 GMT" },
			{ title: "One", date: "Thu, 19 Nov 2026 10:00:00 GMT" },
			{ title: "Backdated", date: "Sun, 01 Nov 2026 10:00:00 GMT" },
		]),
		etag: '"v2"',
		contentType: "text/xml",
	};
	const second = await checkLocalFeed(w.deps, made.feed.id);
	assert.equal(w.asked.at(-1)?.etag, '"v1"');
	assert.deepEqual({ discovered: second.discovered, imported: second.imported }, { discovered: 1, imported: 1 });
	assert.deepEqual((await listLocalFeedItems(w.deps, made.feed.id)).map((i) => i.title), ["Two", "One"]);

	w.pages[url] = { ok: true, status: 304, notModified: true, body: "", etag: '"v2"' };
	const third = await checkLocalFeed(w.deps, made.feed.id);
	assert.equal(third.notModified, true);
	assert.equal((await listLocalFeedItems(w.deps, made.feed.id)).length, 2);
});

test("a site that does not let the tab read it leaves the feed with the reason and where it can be read", async () => {
	const w = world({});
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url: "https://blocked.example.com/rss", timezone: "UTC" });
	assert.equal(made.check, null);
	assert.match(made.error ?? "", /site does not allow it/);
	assert.match(made.error ?? "", /desktop app/);
	// No plan is sold since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS), so no upgrade page either.
	assert.doesNotMatch(made.error ?? "", /upgrade/);
	assert.doesNotMatch(made.error ?? "", /paid plan/);
	const [feed] = await listLocalFeeds(w.deps, PIPE);
	assert.equal(feed.lastError, made.error);
	// A site's own answer is passed on as it is.
	w.pages["https://blocked.example.com/rss"] = { ok: false, status: 404, error: "Feed returned HTTP 404" };
	await assert.rejects(checkLocalFeed(w.deps, feed.id), /HTTP 404/);
});

test("a page that links its feed is followed to the feed; one that does not is refused", async () => {
	const w = world({
		"https://blog.example.com/": '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body>hi</body></html>',
		"https://blog.example.com/feed.xml": feedXml([{ title: "Post", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]),
		"https://plain.example.com/": "<html><body><p>No feed here at all.</p></body></html>",
	});
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url: "https://blog.example.com/", timezone: "UTC" });
	assert.equal(made.error, null);
	assert.equal(made.check?.imported, 1);
	const none = await createLocalFeed(w.deps, { pipelineId: PIPE, url: "https://plain.example.com/", timezone: "UTC" });
	assert.match(none.error ?? "", /no RSS or Atom feed link/);
});

test("refusals: a private address, the same feed twice, an eleventh feed, a bad schedule", async () => {
	const url = "https://feeds.example.com/rss";
	const w = world({ [url]: feedXml([]) });
	await assert.rejects(createLocalFeed(w.deps, { pipelineId: PIPE, url: "http://192.168.1.10/feed" }), /not allowed/);
	await assert.rejects(createLocalFeed(w.deps, { pipelineId: PIPE, url: "ftp://feeds.example.com/x" }), /http or https/);
	await assert.rejects(createLocalFeed(w.deps, { pipelineId: PIPE, url, timeSlots: ["09:00", "10:00"], timezone: "UTC" }), /hour/i);
	await createLocalFeed(w.deps, { pipelineId: PIPE, url, timezone: "UTC" });
	await assert.rejects(createLocalFeed(w.deps, { pipelineId: PIPE, url, timezone: "UTC" }), /already on the pipeline/);
	for (let i = 0; i < 9; i++) await createLocalFeed(w.deps, { pipelineId: PIPE, url: `${url}?n=${i}`, timezone: "UTC" });
	await assert.rejects(createLocalFeed(w.deps, { pipelineId: PIPE, url: `${url}?n=99`, timezone: "UTC" }), /already has 10 RSS feeds/);
	// Another pipeline has its own ten.
	await createLocalFeed(w.deps, { pipelineId: "lpipe_other", url, timezone: "UTC" });
});

test("a feed is read when its time has come, not before, and not while paused", async () => {
	const url = "https://feeds.example.com/rss";
	const w = world({ [url]: feedXml([{ title: "One", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]) });
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url, cadence: "daily", timeSlots: ["09:00"], timezone: "UTC" });
	const reads = () => w.asked.filter((a) => a.url === url).length;
	assert.equal(reads(), 1);
	assert.equal(await checkDueLocalFeeds(w.deps, PIPE), 0, "12:00, next due 09:00 tomorrow");
	w.advance(22 * 3600_000);
	assert.equal(await checkDueLocalFeeds(w.deps, PIPE), 1);
	assert.equal(reads(), 2);
	assert.equal(await checkDueLocalFeeds(w.deps, PIPE), 0, "read once per due time");

	const paused = await updateLocalFeed(w.deps, made.feed.id, { paused: true });
	assert.equal(paused.feed.paused, true);
	assert.equal(paused.feed.nextDueAt, null);
	w.advance(48 * 3600_000);
	assert.equal(await checkDueLocalFeeds(w.deps, PIPE), 0);
	await assert.rejects(checkLocalFeed(w.deps, made.feed.id), /paused/);
	const resumed = await updateLocalFeed(w.deps, made.feed.id, { paused: false });
	assert.equal(resumed.feed.paused, false);
	assert.equal(reads(), 3, "resuming reads the feed");
});

test("deleting a feed removes its items and tells the pipeline; deleting a pipeline's sources tells nobody", async () => {
	const url = "https://feeds.example.com/rss";
	const w = world({ [url]: feedXml([{ title: "One", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]), "https://site.example.com/": "<html><title>Site</title><body><p>" + "Words of the page. ".repeat(10) + "</p></body></html>" });
	const told: string[] = [];
	w.deps.afterDelete = (kind, pipelineId, id) => void told.push(`${kind}:${pipelineId}:${id}`);
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url, timezone: "UTC" });
	await deleteLocalFeed(w.deps, made.feed.id);
	assert.deepEqual(told, [`feed:${PIPE}:${made.feed.id}`]);
	assert.deepEqual(await w.deps.store.all("items"), []);

	await createLocalFeed(w.deps, { pipelineId: PIPE, url, timezone: "UTC" });
	await createLocalSite(w.deps, { pipelineId: PIPE, url: "https://site.example.com/" });
	await deleteLocalWebSourcesOf(w.deps, PIPE);
	assert.equal(told.length, 1);
	for (const store of ["feeds", "items", "sites", "pages"] as const) assert.deepEqual(await w.deps.store.all(store), [], store);
});

const ARTICLE = (title: string, extra = "") =>
	`<html><head><title>${title}</title></head><body><article><p>${`The text of ${title} goes on for a while. `.repeat(8)}</p>${extra}</article></body></html>`;

test("a website keeps each page's text and the addresses of its media, read by the tab", async () => {
	const w = world({
		"https://site.example.com/": ARTICLE("Home", '<img src="/img/hero-photo.jpg" width="1200" height="800"><video src="https://cdn.example.com/clip.mp4"></video>'),
		"https://site.example.com/about": ARTICLE("About"),
	});
	const made = await createLocalSite(w.deps, { pipelineId: PIPE, url: "https://site.example.com/", mode: "pages", pageUrls: ["/about", "/missing"] });
	assert.equal(made.website.pageCount, 3);
	assert.equal(made.website.lastFetchVia, "browser");
	assert.equal(made.website.title, "Home");
	assert.deepEqual({ ingested: made.result.ingested, failed: made.result.failed }, { ingested: 2, failed: 1 });

	const pages = await listLocalSitePages(w.deps, made.website.id);
	assert.deepEqual(pages.map((p) => [new URL(p.url).pathname, p.status]), [["/", "ingested"], ["/about", "ingested"], ["/missing", "failed"]]);
	assert.match(pages[2].error ?? "", /desktop app/);
	const video = pages[0].assets.find((a) => a.kind === "video");
	assert.equal(video?.hostedUrl, "https://cdn.example.com/clip.mp4", "played from the site, not copied");
	assert.ok(pages[0].assets.some((a) => a.kind === "image" && a.hostedUrl === "https://site.example.com/img/hero-photo.jpg"));
	const full = await readLocalSitePage(w.deps, made.website.id, pages[1].id);
	assert.match(full.bodyText, /The text of About/);
	assert.equal((await listLocalSites(w.deps, PIPE)).length, 1);
});

test("discover finds the site's own pages from its links and sitemap, and leaves other sites out", async () => {
	const w = world({
		"https://site.example.com/": ARTICLE("Home", '<a href="/pricing">Pricing</a><a href="https://elsewhere.example.org/x">Away</a>'),
		"https://site.example.com/sitemap.xml": '<?xml version="1.0"?><urlset><url><loc>https://site.example.com/blog</loc></url><url><loc>https://other.example.net/</loc></url></urlset>',
		"https://site.example.com/pricing": ARTICLE("Pricing"),
		"https://site.example.com/blog": ARTICLE("Blog"),
	});
	const res = await answerLocalSourcesRequest(w.deps, "/api/pipeline-websites/discover", { method: "POST", body: JSON.stringify({ pipelineId: PIPE, url: "https://site.example.com/" }) });
	const found = (await res.json()) as { title: string; pages: Array<{ url: string }> };
	assert.equal(found.title, "Home");
	assert.deepEqual(found.pages.map((p) => new URL(p.url).pathname).sort(), ["/", "/blog", "/pricing"]);

	const made = await createLocalSite(w.deps, { pipelineId: PIPE, url: "https://site.example.com/", mode: "discover" });
	assert.equal(made.result.ingested, 3);
});

test("a page that shows nothing without JavaScript is marked failed, and pages off the site are refused", async () => {
	const w = world({ "https://app.example.com/": '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>' });
	const made = await createLocalSite(w.deps, { pipelineId: PIPE, url: "https://app.example.com/" });
	assert.equal(made.result.ok, false);
	assert.match(made.error ?? "", /needs JavaScript/);
	assert.throws(() => resolveLocalPageUrls("https://site.example.com/", ["https://evil.example.org/x"], "pages"), /same site/);
	assert.throws(() => resolveLocalPageUrls("http://localhost:3000/", [], "page"), /not allowed/);
	assert.deepEqual(resolveLocalPageUrls("https://www.site.example.com/a/", ["/b#frag", "https://site.example.com/b"], "pages"), ["https://www.site.example.com/a", "https://www.site.example.com/b", "https://site.example.com/b"]);
});

test("only a local pipeline's requests are answered in the tab, in the shapes the server gives", async () => {
	assert.equal(isLocalSourcesRequest(`/api/pipeline-rss-feeds?pipelineId=${PIPE}`), true);
	assert.equal(isLocalSourcesRequest("/api/pipeline-rss-feeds?pipelineId=0f6c1f0e-1111-2222-3333-444455556666"), false);
	assert.equal(isLocalSourcesRequest("/api/pipeline-rss-feeds", { method: "POST", body: JSON.stringify({ pipelineId: PIPE, url: "https://x.example.com" }) }), true);
	assert.equal(isLocalSourcesRequest("/api/pipeline-rss-feeds", { method: "POST", body: JSON.stringify({ pipelineId: "0f6c1f0e-1111-2222-3333-444455556666" }) }), false);
	assert.equal(isLocalSourcesRequest("/api/pipeline-rss-feeds/lrss_1/check", { method: "POST" }), true);
	assert.equal(isLocalSourcesRequest("/api/pipeline-rss-feeds/0f6c1f0e-1111-2222-3333-444455556666/items"), false);
	assert.equal(isLocalSourcesRequest("/api/pipeline-websites/lweb_1/pages/lwebp_2"), true);
	assert.equal(isLocalSourcesRequest("/api/pipeline-websites/discover", { method: "POST", body: JSON.stringify({ pipelineId: PIPE }) }), true);
	assert.equal(isLocalSourcesRequest("/api/pipeline-configs?pipelineId=" + PIPE), false);

	const url = "https://feeds.example.com/rss";
	const w = world({ [url]: feedXml([{ title: "One", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]) });
	const call = async (path: string, init?: RequestInit) => {
		const res = await answerLocalSourcesRequest(w.deps, path, init);
		return { status: res.status, data: (await res.json()) as Record<string, any> };
	};
	const made = await call("/api/pipeline-rss-feeds", { method: "POST", body: JSON.stringify({ pipelineId: PIPE, url, timezone: "UTC" }) });
	assert.equal(made.status, 201);
	const feedId = made.data.feed.id as string;
	assert.match(feedId, /^lrss_/);
	const listed = await call(`/api/pipeline-rss-feeds?pipelineId=${PIPE}`);
	assert.equal(listed.data.feeds.length, 1);
	assert.equal((await call(`/api/pipeline-rss-feeds/${feedId}/check`, { method: "POST" })).data.ok, true);
	const items = await call(`/api/pipeline-rss-feeds/${feedId}/items`);
	assert.equal(items.data.items.length, 1);
	const item = await call(`/api/pipeline-rss-feeds/${feedId}/items/${items.data.items[0].id}`);
	assert.equal(item.data.item.bodyText, "Body of One");
	assert.equal((await call(`/api/pipeline-rss-feeds/${feedId}`, { method: "PATCH", body: JSON.stringify({ paused: true }) })).data.feed.paused, true);
	assert.equal((await call(`/api/pipeline-rss-feeds/${feedId}/check`, { method: "POST" })).status, 409);
	assert.equal((await call("/api/pipeline-rss-feeds/lrss_nope/items")).status, 404);
	assert.equal((await call(`/api/pipeline-rss-feeds/${feedId}`, { method: "DELETE" })).data.ok, true);
	assert.equal((await call(`/api/pipeline-websites?pipelineId=${PIPE}`)).data.websites.length, 0);
	assert.equal((await call("/api/pipeline-websites/lweb_1", { method: "PATCH", body: "{}" })).status, 400);
});

test("copying a local pipeline to an account leaves its local feed and website files behind, by name", () => {
	const { body, leftBehind } = accountPipelineBody(
		{
			name: "P",
			generation_settings: {
				selectedFiles: {
					a: { provider: "Rss", sourceId: "rss:lrss_1", name: "Episode 3" },
					b: { provider: "Website", sourceId: "web:lweb_2", name: "About page" },
					c: { provider: "Local", name: "clip.mp4" },
					d: { provider: "Rss", sourceId: "rss:0f6c1f0e-1111-2222-3333-444455556666", name: "Account feed item" },
				},
			},
		},
	);
	assert.deepEqual(leftBehind.files.sort(), ["About page", "Episode 3", "clip.mp4"]);
	assert.deepEqual(Object.keys(body.generationSettings.selectedFiles as object), ["d"]);
});

test("in the desktop app, kept items' media is saved onto this computer, a few per check, and a failure is tried again", async () => {
	const url = "https://feeds.example.com/rss";
	const day = (n: number) => `${String(n).padStart(2, "0")} Nov 2026 10:00:00 GMT`;
	const episodes = [1, 2, 3, 4, 5, 6].map((n) => ({ title: `Ep ${n}`, date: day(n), enclosure: `https://cdn.example.com/ep${n}.mp3` }));
	const w = world({ [url]: feedXml([...episodes, { title: "Article", date: day(7) }]) });
	const asked: Array<{ url: string; name: string; folder: string }> = [];
	let failing = new Set(["https://cdn.example.com/ep5.mp3"]);
	w.deps.saveMedia = async (mediaUrl, opts) => {
		asked.push({ url: mediaUrl, ...opts });
		return failing.has(mediaUrl) ? { error: "The media file returned HTTP 503" } : { localFileId: `file_${mediaUrl.split("/").pop()}` };
	};
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url, historyLimit: 7, timezone: "UTC" });
	// Four per check, newest first; the article has no media to save.
	assert.deepEqual(asked.map((a) => a.url.split("/").pop()), ["ep6.mp3", "ep5.mp3", "ep4.mp3", "ep3.mp3"]);
	assert.deepEqual(asked[0], { url: "https://cdn.example.com/ep6.mp3", name: "Ep 6", folder: "Test Feed" });
	assert.equal(made.check?.savedHere, 3);
	let items = await listLocalFeedItems(w.deps, made.feed.id);
	const by = (title: string) => items.find((i) => i.title === title);
	assert.equal(by("Ep 6")?.localFileId, "file_ep6.mp3");
	assert.equal(by("Ep 6")?.hostedUrl, "https://cdn.example.com/ep6.mp3", "the site's address is still there");
	assert.equal(by("Ep 5")?.mediaCopyError, "The media file returned HTTP 503");
	assert.equal(by("Ep 2")?.localFileId, null, "waiting for the next check");

	// The next check finds nothing new, and still saves what is waiting: untried before the one that failed.
	asked.length = 0;
	failing = new Set();
	w.pages[url] = { ok: true, status: 304, notModified: true, body: "" };
	const second = await checkLocalFeed(w.deps, made.feed.id);
	assert.deepEqual(asked.map((a) => a.url.split("/").pop()), ["ep2.mp3", "ep1.mp3", "ep5.mp3"]);
	assert.equal(second.savedHere, 3);
	items = await listLocalFeedItems(w.deps, made.feed.id);
	assert.ok(items.filter((i) => i.hostedUrl).every((i) => i.localFileId && !i.mediaCopyError));
	asked.length = 0;
	await checkLocalFeed(w.deps, made.feed.id);
	assert.deepEqual(asked, [], "nothing is saved twice");
});

test("in the desktop app, a website's media is saved video first, and stays saved when the page is read again", async () => {
	const home = ARTICLE("Home", '<img src="/img/hero-photo.jpg" width="1200" height="800"><video src="https://cdn.example.com/clip.mp4"></video>');
	const w = world({ "https://site.example.com/": home });
	const asked: string[] = [];
	w.deps.saveMedia = async (mediaUrl) => {
		asked.push(mediaUrl);
		return { localFileId: `file_${asked.length}` };
	};
	const made = await createLocalSite(w.deps, { pipelineId: PIPE, url: "https://site.example.com/" });
	assert.deepEqual(asked, ["https://cdn.example.com/clip.mp4", "https://site.example.com/img/hero-photo.jpg"]);
	assert.equal(made.result.savedHere, 2);
	const [page] = await listLocalSitePages(w.deps, made.website.id);
	assert.equal(page.assets.find((a) => a.kind === "video")?.localFileId, "file_1");
	const again = await answerLocalSourcesRequest(w.deps, `/api/pipeline-websites/${made.website.id}/refresh`, { method: "POST" });
	assert.equal(((await again.json()) as { result: { savedHere: number } }).result.savedHere, 0);
	assert.equal(asked.length, 2);
	assert.equal((await listLocalSitePages(w.deps, made.website.id))[0].assets.find((a) => a.kind === "video")?.localFileId, "file_1");
});

test("a feed is read up to its own size setting: 50 MB unless set, any size or no limit, and a change is used on the next read", async () => {
	const url = "https://feeds.example.com/big";
	const w = world({ [url]: feedXml([{ title: "One", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]) });
	const made = await createLocalFeed(w.deps, { pipelineId: PIPE, url, timezone: "UTC" });
	assert.equal(made.feed.maxFeedMb, 50);
	assert.equal(w.asked.at(-1)?.maxBytes, 50 * 1024 * 1024);

	const raised = await updateLocalFeed(w.deps, made.feed.id, { maxFeedMb: 100 });
	assert.equal(raised.feed.maxFeedMb, 100);
	await checkLocalFeed(w.deps, made.feed.id);
	assert.equal(w.asked.at(-1)?.maxBytes, 100 * 1024 * 1024);

	assert.equal((await updateLocalFeed(w.deps, made.feed.id, { maxFeedMb: 5000 })).feed.maxFeedMb, 5000, "no upper limit on what this computer reads");
	await checkLocalFeed(w.deps, made.feed.id);
	assert.equal(w.asked.at(-1)?.maxBytes, 5000 * 1024 * 1024);
	assert.equal((await updateLocalFeed(w.deps, made.feed.id, { maxFeedMb: 0 })).feed.maxFeedMb, 0, "0 is no limit");
	await checkLocalFeed(w.deps, made.feed.id);
	assert.equal(w.asked.at(-1)?.maxBytes, Number.MAX_SAFE_INTEGER);

	const other = "https://feeds.example.com/small";
	w.pages[other] = feedXml([{ title: "Two", date: "Thu, 19 Nov 2026 10:00:00 GMT" }]);
	const small = await createLocalFeed(w.deps, { pipelineId: PIPE, url: other, timezone: "UTC", maxFeedMb: 5 });
	assert.equal(small.feed.maxFeedMb, 5);
	assert.equal(w.asked.at(-1)?.maxBytes, 5 * 1024 * 1024);

	// A feed saved before the setting has no figure of its own.
	const old = await w.deps.store.get<Record<string, unknown>>("feeds", small.feed.id);
	const { maxFeedMb: _gone, ...before } = old ?? {};
	await w.deps.store.put("feeds", before as never);
	assert.equal((await listLocalFeeds(w.deps, PIPE)).find((f) => f.id === small.feed.id)?.maxFeedMb, 50);
});
