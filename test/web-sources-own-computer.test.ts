/**
 * Feeds and websites are read by the owner's own computers, and their media
 * is copied into the owner's storage by the computer that read them: no
 * server of ours fetches from the site (lib/rss/ingest.ts,
 * lib/website/refresh.ts, lib/website/ingest.ts, lib/website/own-machine.ts).
 *
 *   pnpm exec tsx --test test/web-sources-own-computer.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { drainPendingItems, mediaLeftToCopy, saveCopiedFeedMedia } from "../lib/rss/ingest";
import { discoverFeedHref } from "../lib/rss/discover";
import { parseFeedXml } from "../lib/rss/parse-feed";
import { MEDIA_COPY_NOTE } from "../lib/rss/server-read";
import type { RssFeedRow } from "../lib/rss/types";
import { discoverWebsitePages } from "../lib/website/discover-pages";
import { decodeAttribute } from "../lib/util/html-attribute";
import { extractPage } from "../lib/website/extract";
import { ingestWebsitePages, saveCopiedWebsiteMedia } from "../lib/website/ingest";
import { NO_READER_FOR_WEBSITE, ownMachineReader } from "../lib/website/own-machine";
import { refreshWebsiteSource } from "../lib/website/refresh";
import type { WebsiteSourceRow } from "../lib/website/types";
import { type CopyMediaDeps, copyMediaIntoStorage } from "../packages/actioneditor-editor/services/copy-media";

type Row = Record<string, unknown>;

/** Tables in memory: the filters, writes and reads these modules use. */
function db(tables: Record<string, Row[]>) {
	const client = {
		from(table: string) {
			tables[table] ??= [];
			const rows = tables[table];
			const filters: Array<(r: Row) => boolean> = [];
			let patch: Row | null = null;
			let max = Number.POSITIVE_INFINITY;
			const hit = () => rows.filter((r) => filters.every((f) => f(r))).slice(0, max);
			const done = () => {
				const found = hit();
				if (patch) for (const r of found) Object.assign(r, patch);
				return { data: found.map((r) => ({ ...r })), error: null, count: found.length };
			};
			const chain: Record<string, unknown> = {
				select: () => chain,
				update(p: Row) {
					patch = p;
					return chain;
				},
				insert(row: Row) {
					const saved = { id: `${table}-${rows.length + 1}`, ...row };
					rows.push(saved);
					return { select: () => ({ single: async () => ({ data: saved, error: null }) }) };
				},
				eq(col: string, v: unknown) {
					filters.push((r) => r[col] === v);
					return chain;
				},
				is(col: string, v: unknown) {
					filters.push((r) => (r[col] ?? null) === v);
					return chain;
				},
				not(col: string, _op: string, v: unknown) {
					filters.push((r) => (r[col] ?? null) !== v);
					return chain;
				},
				gte: () => chain,
				order: () => chain,
				limit(n: number) {
					max = n;
					return chain;
				},
				maybeSingle: async () => ({ data: done().data[0] ?? null, error: null }),
				// biome-ignore lint/suspicious/noThenProperty: a Supabase builder is awaited.
				then: (resolve: (v: unknown) => unknown) => resolve(done()),
			};
			return chain;
		},
	};
	return client as unknown as SupabaseClient;
}

const PAGE = `<html><head><title>Launch</title></head><body><article><p>${"A long paragraph about the launch. ".repeat(12)}</p><img src="https://site.example/hero.jpg"><video src="https://site.example/clip.mp4"></video></article></body></html>`;

const source = (): WebsiteSourceRow => ({ id: "s1", pipeline_id: "p1", user_id: "u1", url: "https://site.example/", title: null, mode: "page", etag: null, last_modified: null }) as unknown as WebsiteSourceRow;
const pageRow = (over: Row = {}): Row => ({ id: "pg1", source_id: "s1", url: "https://site.example/", title: null, body_text: null, content_hash: null, etag: null, last_modified: null, status: "pending", error: null, script_rendered: false, assets: [], ...over });
const siteTables = (): Record<string, Row[]> => ({
	pipeline_website_sources: [{ ...source() }],
	pipeline_website_pages: [pageRow()],
	pipeline_configs: [{ id: "p1", generation_settings: {} }],
	device_sessions: [],
	mcp_jobs: [],
});

test("a website with no tab open and no machine of the owner's is not read, and says who reads one", async () => {
	const tables = siteTables();
	const out = await refreshWebsiteSource(db(tables), source(), { waitForLocalMs: 20_000, ownMachine: { targets: async () => [], start: async () => null } });
	assert.equal(out.error, NO_READER_FOR_WEBSITE);
	assert.match(String(out.error), /your own open Action Editor tab, the desktop app, or your own Hugging Face machine/);
	assert.doesNotMatch(String(out.error), /Free plan|upgrade|our servers/);
	assert.equal(tables.mcp_jobs.length, 0);
	assert.equal(tables.pipeline_website_pages[0].status, "pending");
	assert.equal(tables.pipeline_website_sources[0].last_error, NO_READER_FOR_WEBSITE);
});

test("with no tab open the owner's own machine reads the pages; its media stays on the site for a computer of theirs to copy", async () => {
	const tables = siteTables();
	const calls: Array<{ url: string; auth: string | null; body: string; redirect: unknown }> = [];
	const fetchImpl = (async (url: string, init: RequestInit) => {
		calls.push({ url, auth: new Headers(init.headers).get("authorization"), body: String(init.body), redirect: init.redirect });
		return Response.json({ ok: true, html: PAGE });
	}) as unknown as typeof fetch;
	const out = await refreshWebsiteSource(db(tables), source(), {
		ownMachine: { targets: async () => [{ instanceId: "hf-u1", url: "https://me-box.hf.space/", token: "tok" }], fetchImpl },
	});
	assert.equal(out.error, undefined);
	assert.equal(out.via, "worker");
	assert.deepEqual(calls, [{ url: "https://me-box.hf.space/control/render-public-page", auth: "Bearer tok", body: JSON.stringify({ url: "https://site.example/" }), redirect: "manual" }]);
	const page = tables.pipeline_website_pages[0];
	assert.equal(page.status, "ingested");
	assert.match(String(page.body_text), /about the launch/);
	const assets = page.assets as Array<{ originalUrl: string; hostedUrl: string | null }>;
	assert.deepEqual(assets.map((a) => [a.originalUrl, a.hostedUrl]), [["https://site.example/hero.jpg", null], ["https://site.example/clip.mp4", null]]);
	assert.deepEqual(out.result?.media, [
		{ pageId: "pg1", url: "https://site.example/hero.jpg", name: "Launch", mediaType: "image" },
		{ pageId: "pg1", url: "https://site.example/clip.mp4", name: "Launch", mediaType: "video" },
	]);
	assert.equal(tables.mcp_jobs.length, 0);
});

test("a private Space is read with its pass; one that turns the call away says why, and a sleeping one is started", async () => {
	const target = { instanceId: "hf-u1", url: "https://me-box.hf.space", token: "tok" };
	const cookies: Array<string | null> = [];
	const passed = (async (_url: string, init: RequestInit) => {
		cookies.push(new Headers(init.headers).get("cookie"));
		return Response.json({ ok: true, html: PAGE });
	}) as unknown as typeof fetch;
	const read = await ownMachineReader(db({}), "u1", { targets: async () => [{ ...target, pass: "short.pass" }], fetchImpl: passed });
	assert.equal(await read?.("https://site.example/"), PAGE);
	assert.deepEqual(cookies, ["spaces-jwt=short.pass"]);

	// A redirect from their machine is not followed, and is no page.
	const moved = (async () => new Response("<html>elsewhere</html>", { status: 302, headers: { location: "https://elsewhere.example/" } })) as unknown as typeof fetch;
	assert.equal(await (await ownMachineReader(db({}), "u1", { targets: async () => [target], fetchImpl: moved }))?.("https://site.example/"), null);

	const turnedAway = (async () => new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
	const tables = siteTables();
	const refused = await refreshWebsiteSource(db(tables), source(), { waitForLocalMs: 20_000, ownMachine: { targets: async () => [target], fetchImpl: turnedAway } });
	assert.match(String(refused.error), /Space is private/);
	assert.equal(tables.pipeline_website_sources[0].last_error, refused.error);

	let started = 0;
	const asleep = { targets: async () => [], start: async () => (started++, "It is starting now.") };
	const waited = await refreshWebsiteSource(db(siteTables()), source(), { waitForLocalMs: 20_000, ownMachine: asleep });
	assert.equal(waited.error, "It is starting now.");
	assert.equal(started, 1);
	// The pipeline agent's own look starts no machine.
	const looked = await refreshWebsiteSource(db(siteTables()), source(), { ownMachine: asleep });
	assert.equal(looked.error, NO_READER_FOR_WEBSITE);
	assert.equal(started, 1);
});

test("an idle tab is given the pages as its own job, shown to no box", async () => {
	const tables = siteTables();
	tables.device_sessions.push({ id: "d", user_id: "u1", disconnected_at: null, activity: null, is_generating: false, user_agent: "Mozilla" });
	const out = await refreshWebsiteSource(db(tables), source(), { ownMachine: { targets: async () => [] } });
	assert.equal(out.via, "queued");
	assert.equal(tables.mcp_jobs.length, 1);
	assert.equal(tables.mcp_jobs[0].tool, "website_poll_source");
	assert.equal((tables.mcp_jobs[0].args as Row).__tabOnly, true);
});

test("a copied page file is kept where the computer put it, and a file already copied is not offered again", async () => {
	const tables = siteTables();
	const supabase = db(tables);
	const first = await ingestWebsitePages(supabase, { source: source(), pages: [{ url: "https://site.example/", html: PAGE }], via: "browser" });
	assert.equal(first.media?.length, 2);
	assert.equal(await saveCopiedWebsiteMedia(supabase, { source: source(), pageId: "pg1", originalUrl: "https://site.example/clip.mp4", hostedUrl: "https://storage.example/clip.mp4", contentType: "video/mp4" }), true);
	assert.equal(await saveCopiedWebsiteMedia(supabase, { source: source(), pageId: "pg1", originalUrl: "https://site.example/other.mp4", hostedUrl: "https://storage.example/x.mp4" }), false);
	const assets = tables.pipeline_website_pages[0].assets as Array<{ originalUrl: string; hostedUrl: string | null }>;
	assert.equal(assets.find((a) => a.originalUrl.endsWith("clip.mp4"))?.hostedUrl, "https://storage.example/clip.mp4");
	const selected = (tables.pipeline_configs[0].generation_settings as { selectedFiles: Record<string, { url?: string }> }).selectedFiles;
	assert.ok(Object.values(selected).some((f) => f.url === "https://storage.example/clip.mp4"), "the copy is on the pipeline");
	// Read again: the copy keeps its place, only the image is still to copy.
	const again = await ingestWebsitePages(supabase, { source: source(), pages: [{ url: "https://site.example/", html: PAGE }], via: "browser" });
	assert.deepEqual(again.media?.map((m) => m.url), ["https://site.example/hero.jpg"]);
});

test("a site's page list is read by the reader given, never fetched from here", async () => {
	const asked: string[] = [];
	const found = await discoverWebsitePages("https://site.example/", async (url) => {
		asked.push(url);
		if (url.endsWith("/sitemap.xml")) return "<urlset><url><loc>https://site.example/about</loc></url></urlset>";
		return `<html><head><title>Home</title></head><body><a href="/pricing">Pricing</a><p>${"text ".repeat(40)}</p></body></html>`;
	});
	assert.deepEqual(asked, ["https://site.example/", "https://site.example/sitemap.xml"]);
	assert.deepEqual(found.pages.map((p) => p.url).sort(), ["https://site.example/", "https://site.example/about", "https://site.example/pricing"]);
	await assert.rejects(discoverWebsitePages("https://site.example/", async () => null), /could not read this website/);
	assert.equal(await ownMachineReader(db({}), "u1", { targets: async () => [] }), null);
});

const feed = (): RssFeedRow => ({ id: "f1", pipeline_id: "p1", user_id: "u1", url: "https://pod.example/rss", title: "Pod" }) as unknown as RssFeedRow;
const item = (id: string, over: Row = {}): Row => ({ id, feed_id: "f1", guid: id, status: "pending", title: `Episode ${id}`, item_url: `https://pod.example/${id}`, enclosure_url: `https://pod.example/${id}.mp3`, enclosure_type: "audio/mpeg", body_text: "Show notes long enough to keep as an article of its own. ".repeat(4), published_at: "2026-12-01T00:00:00Z", hosted_url: null, media_item_id: null, skip_reason: null, ...over });

test("a feed item is kept with its text and a note; its media is offered to the owner's computer, a few a check", async () => {
	const tables: Record<string, Row[]> = { pipeline_rss_items: ["a", "b", "c", "d", "e", "f"].map((id) => item(id)), pipeline_configs: [{ id: "p1", generation_settings: {} }] };
	const supabase = db(tables);
	const out = await drainPendingItems(supabase, { feed: feed() });
	assert.deepEqual(out, { imported: 6, skipped: 0, failed: 0, stillPending: 0 });
	for (const row of tables.pipeline_rss_items) {
		assert.equal(row.status, "ingested");
		assert.equal(row.hosted_url, null);
		assert.equal(row.skip_reason, MEDIA_COPY_NOTE);
	}
	const media = await mediaLeftToCopy(supabase, feed());
	assert.equal(media.length, 4);
	assert.deepEqual(media[0], { itemId: "a", url: "https://pod.example/a.mp3", name: "Episode a", mediaType: "audio" });
	// The computer copied one and says where it went.
	assert.equal(await saveCopiedFeedMedia(supabase, { feed: feed(), itemId: "a", hostedUrl: "https://storage.example/a.mp3", contentType: "audio/mpeg" }), true);
	assert.equal(await saveCopiedFeedMedia(supabase, { feed: feed(), itemId: "nope", hostedUrl: "https://storage.example/z.mp3" }), false);
	assert.equal(tables.pipeline_rss_items[0].hosted_url, "https://storage.example/a.mp3");
	assert.equal(tables.pipeline_rss_items[0].skip_reason, null);
	const selected = (tables.pipeline_configs[0].generation_settings as { selectedFiles: Record<string, { url?: string }> }).selectedFiles;
	assert.ok(Object.values(selected).some((f) => f.url === "https://storage.example/a.mp3"));
	// It is not offered again; the ones never copied are.
	assert.deepEqual((await mediaLeftToCopy(supabase, feed())).map((m) => m.itemId), ["b", "c", "d", "e"]);
});

test("an address written with &amp; is the address with &, on a page, in a feed and in a page's link to its feed", () => {
	const page = extractPage(`<html><head><meta property="og:image" content="https://cdn.example/og.jpg?w=1&amp;sig=a"></head><body><p>Text</p><img src="/i.jpg?w=2&amp;sig=b"><img srcset="/s.jpg?w=1&amp;k=1 1x, /s.jpg?w=2&amp;k=2 2x"><video src="/v.mp4?a=1&#38;b=2"></video></body></html>`, "https://site.example/");
	assert.deepEqual(page.images, ["https://cdn.example/og.jpg?w=1&sig=a", "https://site.example/i.jpg?w=2&sig=b", "https://site.example/s.jpg?w=2&k=2"]);
	assert.deepEqual(page.videos, ["https://site.example/v.mp4?a=1&b=2"]);
	const feed = parseFeedXml(`<rss version="2.0"><channel><title>Pod</title><item><title>One</title><guid>1</guid><enclosure url="https://pod.example/1.mp3?e=1&amp;sig=c" type="audio/mpeg"/></item></channel></rss>`);
	assert.equal(feed.items[0].enclosureUrl, "https://pod.example/1.mp3?e=1&sig=c");
	assert.equal(discoverFeedHref(`<link rel="alternate" type="application/rss+xml" href="/feed?a=1&amp;b=2">`, "https://site.example/"), "https://site.example/feed?a=1&b=2");
	assert.equal(decodeAttribute("a&amp;lt;b &#x26; &#99999999999; &unknown;"), "a&lt;b & &#99999999999; &unknown;");
});

test("a file copied while its address was kept with &amp; is not offered again", async () => {
	const tables = siteTables();
	tables.pipeline_website_pages = [pageRow({ assets: [{ kind: "image", originalUrl: "https://site.example/i.jpg?w=2&amp;sig=b", hostedUrl: "https://storage.example/i.jpg", contentType: "image/jpeg", mediaItemId: null }] })];
	const out = await ingestWebsitePages(db(tables), { source: source(), pages: [{ url: "https://site.example/", html: `<html><body><p>${"Words. ".repeat(60)}</p><img src="/i.jpg?w=2&amp;sig=b"></body></html>` }], via: "browser" });
	assert.deepEqual(out.media, []);
	const [asset] = tables.pipeline_website_pages[0].assets as Array<{ originalUrl: string; hostedUrl: string }>;
	assert.deepEqual([asset.originalUrl, asset.hostedUrl], ["https://site.example/i.jpg?w=2&sig=b", "https://storage.example/i.jpg"]);
});

/** This computer, with its network and storage in memory. */
function computer() {
	const held = new Map<string, string>();
	const did = { pulled: 0, uploaded: 0, clock: 1_000 };
	const deps: CopyMediaDeps = {
		pull: async () => {
			did.pulled++;
			return { file: new File(["x"], "a.jpg", { type: "image/jpeg" }) };
		},
		upload: async () => ({ url: `https://storage.example/${++did.uploaded}.jpg` }),
		store: { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => void held.set(k, v) },
		wait: async () => {},
		now: () => did.clock,
	};
	return { deps, did };
}
const MEDIA = [{ itemId: "i1", url: "https://site.example/a.jpg", name: "A", mediaType: "image" }];
const copy = (deps: CopyMediaDeps, answer: () => Promise<Response>, seen: string[] = []) =>
	copyMediaIntoStorage(MEDIA, (raw) => String(raw.itemId), (_item, stored) => {
		seen.push(stored.url);
		return answer();
	}, undefined, undefined, deps);

test("an uploaded file whose report did not arrive is reported at the next check, not uploaded again", async () => {
	const { deps, did } = computer();
	const seen: string[] = [];
	assert.deepEqual(await copy(deps, () => Promise.reject(new TypeError("Failed to fetch")), seen), { copied: 0, left: 1 });
	assert.equal(seen.length, 3, "tried again before giving up");
	assert.deepEqual(await copy(deps, async () => new Response(null, { status: 400 }), seen), { copied: 0, left: 1 });
	assert.deepEqual(await copy(deps, async () => Response.json({ ok: true }), seen), { copied: 1, left: 0 });
	assert.deepEqual([did.pulled, did.uploaded], [1, 1]);
	assert.deepEqual([...new Set(seen)], ["https://storage.example/1.jpg"]);
	// Reported: nothing is remembered, so the same address offered anew is a new copy.
	await copy(deps, async () => Response.json({ ok: true }));
	assert.equal(did.uploaded, 2);
});

test("a short break in the connection is ridden out; a remembered copy is forgotten after a month or when its item is gone", async () => {
	const { deps, did } = computer();
	let tries = 0;
	assert.deepEqual(await copy(deps, async () => new Response(null, { status: ++tries < 3 ? 502 : 200 })), { copied: 1, left: 0 });
	assert.equal(did.uploaded, 1);
	await copy(deps, async () => new Response(null, { status: 500 }));
	did.clock += 31 * 24 * 60 * 60_000;
	await copy(deps, async () => new Response(null, { status: 404 }));
	assert.equal(did.uploaded, 3);
	await copy(deps, async () => Response.json({ ok: true }));
	assert.equal(did.uploaded, 4);
});
