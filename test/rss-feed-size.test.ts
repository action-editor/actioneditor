/**
 * A feed's size setting (lib/rss/types.ts), the cap the server's fetch holds
 * a feed to (lib/rss/public-url.ts), and the cut a tab makes before it hands
 * a large feed to our server (lib/rss/trim-feed.ts).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { schemaColumn, schemaTable } from "./helpers/schema-sql";
import { uploadForUserByUrl } from "../integrations/highlevel/url-copy";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";
import { pulledSourceFrom, pullUrlInOwnerTab, urlPullError } from "../lib/mcp/source-pull-local";
import { serializeFeed } from "../lib/rss/feeds";
import { freeFetchError } from "../lib/rss/poll";
import { MEDIA_COPY_NOTE } from "../lib/rss/server-read";
import { storedMediaUrl } from "../lib/rss/copied-media";
import { SERVER_COPY_MAX_BYTES, URL_COPY_MAX_BYTES } from "../lib/util/url-bytes";
import { pulledFileNameAndType } from "../packages/actioneditor-editor/services/pull-url-file";
import { parseFeedXml } from "../lib/rss/parse-feed";
import { trimFeedXml } from "../lib/rss/trim-feed";
import {
	DEFAULT_FEED_MAX_MB,
	FEED_BODY_MAX_BYTES,
	FEED_POST_MAX_BYTES,
	feedMaxBytes,
	feedTooLargeMessage,
	FEED_MAX_MB_CHOICES,
	NO_FEED_LIMIT,
	parseFeedMaxMb,
	PUBLIC_DOC_MAX_BYTES,
	type RssFeedRow,
} from "../lib/rss/types";

test("the setting is a whole number of MB, 50 when absent, 0 for no limit, with no upper limit for this computer", () => {
	assert.equal(DEFAULT_FEED_MAX_MB, 50);
	assert.equal(FEED_BODY_MAX_BYTES, 50 * 1024 * 1024);
	assert.equal(parseFeedMaxMb(undefined), 50);
	assert.equal(parseFeedMaxMb(null), 50);
	assert.equal(parseFeedMaxMb("abc"), 50);
	assert.equal(parseFeedMaxMb(""), 50);
	assert.equal(parseFeedMaxMb(20), 20);
	assert.equal(parseFeedMaxMb("25"), 25);
	assert.equal(parseFeedMaxMb(12.9), 12);
	assert.equal(parseFeedMaxMb(0.4), 1);
	assert.equal(parseFeedMaxMb(0), NO_FEED_LIMIT);
	assert.equal(parseFeedMaxMb(-4), NO_FEED_LIMIT);
	assert.equal(parseFeedMaxMb(4000), 4000, "no upper limit");
	const MB = 1024 * 1024;
	// This computer (a tab, the desktop app): whatever the setting says.
	assert.equal(feedMaxBytes(undefined), 50 * MB);
	assert.equal(feedMaxBytes(5), 5 * MB);
	assert.equal(feedMaxBytes(4000), 4000 * MB);
	assert.equal(feedMaxBytes(0), Number.MAX_SAFE_INTEGER);
	assert.equal(feedTooLargeMessage(feedMaxBytes(50)), "Feed is larger than 50 MB");
	assert.equal(feedTooLargeMessage(PUBLIC_DOC_MAX_BYTES), "Feed is larger than 5 MB");
	// What a tab posts fits a 4.5 MB request with room for JSON escaping.
	assert.ok(FEED_POST_MAX_BYTES < 4_000_000);
	assert.deepEqual([...FEED_MAX_MB_CHOICES], [5, 10, 25, 50, 100, 250, 500, 0]);
});

test("a feed row from before the column reads as 50; one with a figure shows it", () => {
	const row = { id: "f", pipeline_id: "p", url: "https://x.example/rss", time_slots: [], active_days: [] } as unknown as RssFeedRow;
	assert.equal(serializeFeed(row).maxFeedMb, 50);
	assert.equal(serializeFeed({ ...row, max_feed_mb: 20 }).maxFeedMb, 20);
});

test("the tab's job carries a feed's size setting, and creating, updating and copying a feed carry it", () => {
	const poll = readFileSync("lib/rss/poll.ts", "utf8");
	assert.equal(poll.match(/maxBytes: feedMaxBytes\(feed\.max_feed_mb\)/g)?.length, 1, "the tab's job carries the setting as it is");
	assert.doesNotMatch(readFileSync("desktop/src/main.ts", "utf8"), /Math\.min\(asked/, "the desktop app reads for itself, with no upper limit of ours");
	const feeds = readFileSync("lib/rss/feeds.ts", "utf8");
	assert.match(feeds, /opts\.body\.maxFeedMb != null \? \{ max_feed_mb: parseFeedMaxMb\(opts\.body\.maxFeedMb\) \}/);
	assert.match(feeds, /patch\.max_feed_mb = parseFeedMaxMb\(body\.maxFeedMb\)/);
	assert.match(readFileSync("lib/pipeline/duplicate.ts", "utf8"), /history_limit, max_feed_mb"/);
	assert.equal(schemaColumn("pipeline_rss_feeds", "max_feed_mb"), '"max_feed_mb" integer DEFAULT 50 NOT NULL');
	assert.ok(schemaTable("pipeline_rss_feeds").includes('CONSTRAINT "pipeline_rss_feeds_max_feed_mb_check" CHECK (("max_feed_mb" >= 0))'), "no upper limit");
	// A page or sitemap, which has no feed's setting, stays at 5 MB.
	assert.match(readFileSync("lib/rss/public-url.ts", "utf8"), /opts\.maxBytes \?\? PUBLIC_DOC_MAX_BYTES/);
	const relay = readFileSync("packages/actioneditor-editor/services/mcp-relay-handlers.ts", "utf8");
	assert.match(relay, /xml: trimFeedXml\(fetched\.body \?\? "", FEED_POST_MAX_BYTES\)\.xml/);
});

function rss(items: Array<{ title: string; date?: string }>, pad = 0): string {
	return `<?xml version="1.0"?><rss version="2.0"><channel><title>Long Show</title><link>https://show.example</link>${items
		.map((i) => `<item><title>${i.title}</title><guid>${i.title}</guid>${i.date ? `<pubDate>${i.date}</pubDate>` : ""}<description>${"d".repeat(pad)}</description></item>`)
		.join("")}</channel></rss>`;
}
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toUTCString();

test("a feed within the budget is left exactly as it is", () => {
	const xml = rss([{ title: "a", date: day(2) }, { title: "b", date: day(1) }]);
	const out = trimFeedXml(xml, 10_000);
	assert.equal(out.trimmed, false);
	assert.equal(out.xml, xml);
});

test("a feed over the budget keeps its newest items, whole, and still parses", () => {
	const items = Array.from({ length: 40 }, (_, i) => ({ title: `ep${40 - i}`, date: day(40 - i) }));
	const xml = rss(items, 1000);
	const out = trimFeedXml(xml, 10_000);
	assert.equal(out.trimmed, true);
	assert.equal(out.total, 40);
	assert.ok(out.kept > 3 && out.kept < 40, String(out.kept));
	assert.ok(new TextEncoder().encode(out.xml).length <= 10_000);
	const parsed = parseFeedXml(out.xml);
	assert.equal(parsed.title, "Long Show");
	assert.deepEqual(parsed.items.map((i) => i.title), items.slice(0, out.kept).map((i) => i.title), "the top of a newest-first feed");
});

test("a feed written oldest first keeps its last items, in their order", () => {
	const items = Array.from({ length: 40 }, (_, i) => ({ title: `ep${i + 1}`, date: day(i + 1) }));
	const out = trimFeedXml(rss(items, 1000), 10_000);
	assert.equal(out.trimmed, true);
	const titles = parseFeedXml(out.xml).items.map((i) => i.title);
	assert.deepEqual(titles, items.slice(-out.kept).map((i) => i.title));
	assert.equal(titles.at(-1), "ep40");
});

test("Atom entries are cut the same way, multi-byte text is counted in bytes, and a document with no items is left alone", () => {
	const entries = Array.from({ length: 30 }, (_, i) => `<entry><title>é${30 - i}</title><id>e${30 - i}</id><updated>${new Date(Date.UTC(2026, 0, 30 - i)).toISOString()}</updated><summary>${"日".repeat(300)}</summary></entry>`);
	const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>A</title>${entries.join("")}</feed>`;
	const out = trimFeedXml(atom, 8_000);
	assert.equal(out.trimmed, true);
	assert.ok(new TextEncoder().encode(out.xml).length <= 8_000);
	assert.equal(parseFeedXml(out.xml).items[0].title, "é30");
	assert.equal(parseFeedXml(out.xml).items.length, out.kept);
	const page = `<html>${"x".repeat(20_000)}</html>`;
	assert.deepEqual(trimFeedXml(page, 8_000), { xml: page, trimmed: false, total: 0, kept: 0 });
});

test("our server reads no feed and no website and copies none of their media: the owner's own computers do", () => {
	const read = (p: string) => readFileSync(p, "utf8");
	const rule = read("lib/rss/server-read.ts");
	assert.doesNotMatch(rule, /import |export (async )?function/, "a note only: there is no plan whose files our server fetches");
	// Nothing that reads a feed or a website, or keeps its items and pages, can fetch from another site.
	const fetches = /fetchPublicFeed|serverMayRead|importMediaLinkServerSide|verifyMediaLink|readUrlBytes|requestPublicUrl|tryRenderPublicPage|via: "server"/;
	for (const file of ["lib/rss/poll.ts", "lib/rss/ingest.ts", "lib/website/refresh.ts", "lib/website/ingest.ts", "lib/website/discover-pages.ts", "lib/website/create.ts", "app/api/pipeline-websites/discover/route.ts", "app/api/pipeline-websites/[id]/ingest-document/route.ts", "app/api/pipeline-rss-feeds/[id]/ingest-document/route.ts"]) {
		assert.doesNotMatch(read(file), fetches, file);
	}
	assert.ok(!existsSync("lib/website/worker-render.ts"), "no box of ours opens a page for a website source");
	// The jobs are the owner's own tab's: no box is shown them.
	assert.match(read("lib/rss/poll.ts"), /countTowardDaily: opts\.countTowardDaily === true,\s+\/\/[^\n]+\n\s+__tabOnly: true,/);
	assert.match(read("lib/website/refresh.ts"), /__tabOnly: true,/);
	// A website's pages the tab could not read, and its page list, go to the owner's own machine.
	const machine = read("lib/website/own-machine.ts");
	assert.match(machine, /ownCloudControlTargets/);
	assert.match(machine, /\/control\/render-public-page/);
	assert.match(machine, /redirect: OWN_CLOUD_REDIRECT/);
	assert.match(read("app/api/pipeline-websites/discover/route.ts"), /const read = await ownMachineReader\(supabase, membership\.ownerId\);\s+if \(!read\) \{\s+return Response\.json\(\{ error: await noWebsiteReader\(supabase, membership\.ownerId\) \}, \{ status: 409 \}\);/);
	const section = read("packages/actioneditor-editor/editor/WebsiteSourcesSection.tsx");
	assert.ok(section.indexOf("await discoverPagesInTab(url.trim())") < section.indexOf('sourcesFetch("/api/pipeline-websites/discover"'), "the tab is asked before the route");
	// The computer that read the feed or the pages copies the media into storage and says where it went.
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.equal(handlers.match(/await copyMediaIntoStorage\(/g)?.length, 2, "the feed job and the website job");
	const copier = read("packages/actioneditor-editor/services/copy-media.ts");
	assert.match(copier, /pull: pullFileToThisComputer,/);
	assert.match(copier, /upload: \(file\) => uploadToSource\(\{ provider: "SharedStorage"/);
	assert.match(read("app/api/pipeline-rss-feeds/[id]/items/[itemId]/route.ts"), /await saveCopiedFeedMedia\(supabase,/);
	assert.match(read("app/api/pipeline-websites/[id]/pages/route.ts"), /await saveCopiedWebsiteMedia\(supabase,/);
});

test("where a copied file went is an https address on a public host, or it is refused", () => {
	assert.equal(storedMediaUrl("https://storage.example.com/a/b.mp4"), "https://storage.example.com/a/b.mp4");
	for (const bad of ["http://storage.example.com/a.mp4", "javascript:alert(1)", "https://localhost/a.mp4", "https://127.0.0.1/a.mp4", "", null, 7, `https://example.com/${"a".repeat(4100)}`]) {
		assert.equal(storedMediaUrl(bad), null, String(bad).slice(0, 40));
	}
});

test("a Free account's messages name the upgrade page only while a plan is on sale (none since 2026-12-11)", () => {
	for (const text of [freeFetchError("feed", true), freeFetchError("feed", false), freeFetchError("website", true), freeFetchError("website", false)]) {
		assert.doesNotMatch(text, /upgrade/);
		assert.match(text, /desktop app/);
	}
	assert.match(MEDIA_COPY_NOTE, /^Media not copied yet: your open Action Editor tab or the desktop app copies it into your storage/);
});

test("what is said when a file at a URL was not brought in is the same on every plan", () => {
	const none = urlPullError({ pulled: null, tabTried: false, reason: null });
	assert.match(none, /^No open, idle Action Editor tab or desktop app was there to download it\. A file on another site is downloaded by your own computer, never by our servers/);
	assert.match(none, /upload it \(account_upload_link\)\.$/);
	assert.match(urlPullError({ pulled: null, tabTried: true, reason: "This site does not let a browser tab read it" }), /^Your computer could not download it \(This site does not let a browser tab read it\)\./);
	assert.doesNotMatch(none, /plan|upgrade/i);
});

test("a file added by its URL is downloaded by the owner's computer only; our server reads just what is already in storage", async () => {
	const tool = readFileSync("lib/mcp/tools/sources.ts", "utf8");
	assert.doesNotMatch(tool, /serverMayRead|featureAllowed/, "no plan lets our server fetch it");
	const own = tool.indexOf("const ours = isOwnSupabaseStorageUrl(classified.fetchUrl) || isGhlUrl(classified.fetchUrl)");
	const pull = tool.indexOf("? await pullUrlInOwnerTab(ctx.supabase, ctx.userId, { url: classified.fetchUrl", own);
	const refuse = tool.indexOf("if (local && !local.pulled) throw new McpToolError(urlPullError(local), 422);", pull);
	const unread = tool.indexOf("} else if (!ours) {", refuse);
	const verify = tool.indexOf("checked = await verifyMediaLink(url", unread);
	const copy = tool.indexOf("imported = await importMediaLinkServerSide({", verify);
	assert.ok(own > 0 && own < pull && pull < refuse && refuse < unread && unread < verify && verify < copy, "only a file in our storage reaches our server's check and copy");
	// A document the same way.
	const doc = tool.slice(tool.indexOf("async function addDocumentSourceFromUrl("), tool.indexOf("async function collectOwnedDocumentRefs("));
	assert.match(doc, /if \(ours\) \{\s+added = await addDocumentFromUrl\(/);
	assert.match(doc, /\} else \{[^}]*await pullUrlInOwnerTab\(ctx\.supabase, ctx\.userId, \{ url: fetchUrl, name, mediaType: "document" \}\)/);
	assert.equal(SERVER_COPY_MAX_BYTES, 400 * 1024 * 1024);
	assert.equal(URL_COPY_MAX_BYTES, 200 * 1024 * 1024, "the general cap, and the move back's, stay");
	assert.match(readFileSync("lib/mcp/hosted-import.ts", "utf8"), /maxBytes: SERVER_COPY_MAX_BYTES,\s+timeoutMs: SERVER_COPY_TIMEOUT_MS,/);
	// The copy reads to the cap it is given.
	const seen: unknown[] = [];
	await uploadForUserByUrl(
		{ internalUserId: "u", filename: "a.mp4", fileUrl: "https://cdn.example.com/a.mp4", maxBytes: SERVER_COPY_MAX_BYTES, timeoutMs: 180_000 },
		{
			readUrlBytes: async (_url, opts) => {
				seen.push(opts);
				return { bytes: new ArrayBuffer(4), contentType: "video/mp4" };
			},
			tryUserGhlUpload: async () => ({ url: "https://storage.googleapis.com/msgsndr/loc/media/a.mp4", storage: "ghl", ghl: { locationId: "loc", mediaId: "m1" } }) as never,
			dropEntry: async () => {},
		},
	).catch(() => {});
	assert.deepEqual(seen, [{ cap: 400 * 1024 * 1024, timeoutMs: 180_000 }]);
	// The tab's half is registered, and uploads to My Files.
	const relay = readFileSync("packages/actioneditor-editor/services/mcp-relay-handlers.ts", "utf8");
	assert.match(relay, /source_pull_url: sourcePullUrl,/);
	assert.match(relay, /uploadToSource\(\{ provider: "SharedStorage", sourceId: "", parentFolderId: "", file: got\.file, workflowSave: args\[WORKFLOW_SAVE_ARG\] \}\)/);
});

test("what the tab hands back is read strictly", () => {
	assert.equal(pulledSourceFrom(null), null);
	assert.equal(pulledSourceFrom({ url: "javascript:alert(1)" }), null);
	assert.deepEqual(pulledSourceFrom({ url: "https://storage.example/a.mp4", fileId: "m1", contentType: "video/mp4", sizeBytes: 12, via: "desktop", extra: 1 }), {
		url: "https://storage.example/a.mp4", fileId: "m1", contentType: "video/mp4", sizeBytes: 12, via: "desktop",
	});
	// `storedIn` (Included Storage, removed) is not read any more.
	assert.deepEqual(pulledSourceFrom({ url: "https://storage.example/a.mp4", storedIn: "IncludedStorage" }), {
		url: "https://storage.example/a.mp4", fileId: null, contentType: null, sizeBytes: null, via: "direct",
	});
});

test("asking the owner's tab: no tab, a tab that brings the file in, one that cannot, and one that runs out of time", async () => {
	type Row = { id: string; status: string; error?: string | null; result?: unknown; tool?: string; args?: unknown };
	const fake = (onInsert: (row: Row) => void) => {
		const rows: Row[] = [];
		const supabase = {
			from: () => ({
				insert: (row: Omit<Row, "id">) => ({ select: () => ({ single: async () => { const r = { ...row, id: `j${rows.length + 1}` }; rows.push(r); onInsert(r); return { data: { id: r.id }, error: null }; } }) }),
				select: () => ({ eq: (_c: string, id: string) => ({ maybeSingle: async () => ({ data: rows.find((r) => r.id === id) ?? null }) }) }),
				update: (patch: Partial<Row>) => ({ eq: (_c: string, id: string) => ({ in: (_c2: string, statuses: string[]) => ({ select: async () => { const r = rows.find((x) => x.id === id && statuses.includes(x.status)); if (r) Object.assign(r, patch); return { data: r ? [{ id }] : [] }; } }) }) }),
			}),
		};
		return { supabase: supabase as never, rows };
	};
	const file = { url: "https://cdn.example.com/a.mp4", name: "a", mediaType: "video" };
	const fast = { waitMs: 60, pollMs: 5 };

	const none = fake(() => {});
	assert.deepEqual(await pullUrlInOwnerTab(none.supabase, "u", file, { ...fast, idleTab: async () => false }), { pulled: null, tabTried: false, reason: null });
	assert.equal(none.rows.length, 0, "no job when no tab is open");

	const ok = fake((row) => { row.status = "done"; row.result = { url: "https://storage.example/a.mp4", fileId: "m1", sizeBytes: 9, via: "direct" }; });
	const got = await pullUrlInOwnerTab(ok.supabase, "u", file, { ...fast, idleTab: async () => true });
	assert.equal(got.pulled?.url, "https://storage.example/a.mp4");
	// Stamped for the person's own tab or desktop app: no box is shown it (app/api/worker/pending).
	assert.deepEqual([ok.rows[0].tool, ok.rows[0].args], ["source_pull_url", { ...file, __tabOnly: true }]);

	const blocked = fake((row) => { row.status = "error"; row.error = "This site does not let a browser tab read it"; });
	assert.deepEqual(await pullUrlInOwnerTab(blocked.supabase, "u", file, { ...fast, idleTab: async () => true }), { pulled: null, tabTried: true, reason: "This site does not let a browser tab read it" });

	const slow = fake((row) => { row.status = "running"; });
	const late = await pullUrlInOwnerTab(slow.supabase, "u", file, { ...fast, idleTab: async () => true });
	assert.deepEqual(late, { pulled: null, tabTried: true, reason: "the tab did not finish in time" });
	assert.equal(slow.rows[0].status, "error", "a tab still working is told to stop, so the file is not copied twice");
	assert.equal(slow.rows[0].error, MCP_JOB_CANCELLED);
});

test("a file this computer pulls gets a name and a type storage can place", () => {
	const of = (o: Partial<Parameters<typeof pulledFileNameAndType>[0]>) => pulledFileNameAndType({ url: "https://cdn.example.com/x", name: "", answeredType: null, mediaType: "video", ...o });
	assert.deepEqual(of({ url: "https://cdn.example.com/shows/Ep%201.mp3", answeredType: "audio/mpeg; charset=binary" }), { name: "Ep 1.mp3", type: "audio/mpeg" });
	assert.deepEqual(of({ url: "https://cdn.example.com/dl?id=4", name: "Launch video", answeredType: "application/octet-stream", mediaType: "video" }), { name: "Launch video.mp4", type: "video/mp4" });
	assert.deepEqual(of({ url: "https://cdn.example.com/a.MOV", name: "", answeredType: "" }), { name: "a.mov", type: "video/quicktime" });
	assert.deepEqual(of({ name: "cover.png", answeredType: "text/html", mediaType: "image" }), { name: "cover.png", type: "image/png" });
	assert.deepEqual(of({ mediaType: "audio" }), { name: "file.mp3", type: "audio/mpeg" });
});
