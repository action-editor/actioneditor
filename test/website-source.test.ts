/**
 * Covers source_add_website, source_list_websites, source_set_website_pages,
 * source_refresh_website, source_delete_website, source_get_website_page.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { slicePlannerSources } from "../lib/pipeline/agent/source-slices";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";
import {
	normalizeSelectedFileSource,
	omitSelectedFilesForSource,
	selectedFileCompositeKey,
} from "../lib/pipeline/selected-files";
import { groupByDomain, websiteDomain } from "../lib/website/domains";
import { websitePageReadable } from "../lib/website/read";
import { extractPage, isJsShell, sitemapLocs } from "../lib/website/extract";
import { filesFromPages, pageContentHash } from "../lib/website/ingest";
import {
	WEBSITE_PROVIDER,
	websiteMediaFileId,
	websiteSourceId,
	websiteTextFileId,
} from "../lib/website/types";
import {
	resolveWebsitePageUrls,
	WebsiteSourceError,
} from "../lib/website/urls";

const HTML = `<!doctype html>
<html><head>
<title>Garden Notes</title>
<meta property="og:title" content="Garden Notes">
<meta property="og:image" content="https://cdn.example.com/hero.jpg">
<link rel="icon" href="/favicon.ico">
</head><body>
<nav>Home</nav>
<article>
<h2>Tomatoes</h2>
<p>Plant them deep.</p>
<img src="/photos/tomato.png" width="800" height="600">
<img src="data:image/gif;base64,abc">
<img src="/pixel.gif" width="1" height="1">
<video src="/clips/bed.mp4"></video>
<audio><source src="/audio/birds.mp3" type="audio/mpeg"></audio>
<p><a href="/about">About</a> <a href="https://other.example/nope">Off</a></p>
</article>
</body></html>`;

describe("website extract", () => {
	it("pulls article text, images, video, and audio, and skips junk", () => {
		const page = extractPage(HTML, "https://www.example.com/garden");
		assert.equal(page.title, "Garden Notes");
		assert.match(page.text, /## Tomatoes/);
		assert.match(page.text, /Plant them deep/);
		assert.ok(page.images.includes("https://cdn.example.com/hero.jpg"));
		assert.ok(
			page.images.includes("https://www.example.com/photos/tomato.png"),
		);
		assert.equal(
			page.images.some((u) => u.startsWith("data:")),
			false,
		);
		assert.equal(
			page.images.some((u) => u.includes("pixel")),
			false,
		);
		assert.deepEqual(page.videos, ["https://www.example.com/clips/bed.mp4"]);
		assert.deepEqual(page.audios, ["https://www.example.com/audio/birds.mp3"]);
		assert.ok(page.links.includes("https://www.example.com/about"));
		assert.equal(
			page.links.some((u) => u.includes("other.example")),
			false,
		);
		assert.equal(isJsShell(page), false);
	});

	it("treats an empty app shell as script-rendered", () => {
		const page = extractPage(
			"<html><head><title>App</title></head><body><div id='root'></div></body></html>",
			"https://app.example.com/",
		);
		assert.equal(isJsShell(page), true);
	});

	it("reads same-site sitemap locs", () => {
		const locs = sitemapLocs(
			"<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://evil.test/b</loc></url></urlset>",
			"https://example.com/",
		);
		assert.deepEqual(locs, ["https://example.com/a"]);
	});
});

describe("website reading", () => {
	it("reads a selected page that still has saved text after a failed refetch", () => {
		const pageId = "page-1";
		assert.equal(
			websitePageReadable({
				status: "failed",
				hasStoredContent: true,
				pageId,
				selectedFileIds: new Set([`${pageId}:text`]),
			}),
			true,
		);
		assert.equal(
			websitePageReadable({
				status: "failed",
				hasStoredContent: true,
				pageId,
				selectedFileIds: new Set(),
			}),
			false,
		);
		assert.equal(
			websitePageReadable({
				status: "ingested",
				hasStoredContent: true,
				pageId,
				selectedFileIds: new Set(),
			}),
			true,
		);
	});
});

describe("website domains", () => {
	it("groups pages from the same host, ignoring www", () => {
		assert.equal(websiteDomain("https://www.Example.com/a"), "example.com");
		assert.equal(websiteDomain("https://example.com/b"), "example.com");
		const groups = groupByDomain([
			{ url: "https://www.example.com/a" },
			{ url: "https://example.com/b" },
			{ url: "https://other.test/" },
		]);
		assert.deepEqual(
			groups.map((g) => g.domain),
			["example.com", "other.test"],
		);
		assert.equal(groups[0]?.items.length, 2);
	});
});

describe("website page list", () => {
	it("keeps the root and same-site pages, and rejects other hosts", () => {
		const urls = resolveWebsitePageUrls(
			"https://example.com/start/",
			["/pricing", "https://www.example.com/about"],
			"pages",
		);
		assert.deepEqual(urls, [
			"https://example.com/start",
			"https://example.com/pricing",
			"https://www.example.com/about",
		]);
		assert.throws(
			() =>
				resolveWebsitePageUrls(
					"https://example.com/",
					["https://other.test/x"],
					"pages",
				),
			WebsiteSourceError,
		);
		assert.deepEqual(
			resolveWebsitePageUrls("https://example.com/only", ["/nope"], "page"),
			["https://example.com/only"],
		);
	});

});

describe("website kit + planner slices", () => {
	it("normalizes Website source ids and drops them on delete", () => {
		const n = normalizeSelectedFileSource("Website", "abc");
		assert.equal(n.provider, WEBSITE_PROVIDER);
		assert.equal(n.sourceId, websiteSourceId("abc"));
		const key = selectedFileCompositeKey(
			websiteSourceId("src"),
			websiteTextFileId("p1"),
		);
		const next = omitSelectedFilesForSource(
			{
				[key]: {
					fileId: websiteTextFileId("p1"),
					sourceId: websiteSourceId("src"),
					provider: "Website",
					name: "Page",
				},
				keep: {
					fileId: "x",
					sourceId: "rss:feed",
					provider: "Rss",
					name: "Keep",
				},
			},
			websiteSourceId("src"),
			"Website",
		);
		assert.equal(next[key], undefined);
		assert.ok(next.keep);
	});

	it("selects text and hosted media from an ingested page", () => {
		const files = filesFromPages("src", [
			{
				id: "p1",
				source_id: "src",
				url: "https://example.com/a",
				title: "A",
				body_text: "Hello garden",
				content_hash: pageContentHash("Hello garden", [
					"https://cdn.example.com/a.jpg",
				]),
				etag: null,
				last_modified: null,
				status: "ingested",
				error: null,
				script_rendered: false,
				assets: [
					{
						kind: "image",
						originalUrl: "https://cdn.example.com/a.jpg",
						hostedUrl: "https://files.example/a.jpg",
						contentType: "image/jpeg",
						mediaItemId: null,
					},
				],
			},
		]);
		assert.equal(files[0]?.fileId, websiteTextFileId("p1"));
		assert.equal(files[0]?.contentType, "text/plain");
		assert.equal(
			files[1]?.fileId,
			websiteMediaFileId("p1", "https://cdn.example.com/a.jpg"),
		);
		assert.equal(files[1]?.url, "https://files.example/a.jpg");
	});

	it("turns a page into slideshow chapters and a video page into clip wrap", () => {
		const article = slicePlannerSources(
			{
				notes: "",
				blocks: [
					{
						id: "page-1",
						kind: "website",
						title: "Garden",
						text: "## Tomatoes\nPlant them deep in warm soil so the buried stems grow extra roots along the trench.\n\n## Water\nWater in the morning and keep the leaves dry so blight does not spread across the bed.",
						imageUrls: ["https://files.example/tomato.jpg"],
					},
				],
				footage: [],
				ocrCandidates: [],
				rssChecked: false,
			},
			normalizePipelineAgent({
				brandIdeasPerRun: 4,
				documentTreatment: "slideshow",
			}),
		);
		assert.ok(article.slices.length >= 2);
		assert.equal(article.slices[0]?.kind, "website");
		assert.equal(article.slices[0]?.teachingForm, "slideshow");
		assert.deepEqual(article.slices[0]?.imageUrls, [
			"https://files.example/tomato.jpg",
		]);

		const video = slicePlannerSources(
			{
				notes: "",
				blocks: [
					{
						id: "page-2",
						kind: "website",
						title: "Clip",
						text: "Short",
						enclosureUrl: "https://files.example/bed.mp4",
					},
				],
				footage: [],
				ocrCandidates: [],
				rssChecked: false,
			},
			normalizePipelineAgent({ brandIdeasPerRun: 2 }),
		);
		assert.equal(video.slices.length, 1);
		assert.equal(video.slices[0]?.teachingForm, "clip_wrap");
		assert.equal(
			video.slices[0]?.enclosureUrl,
			"https://files.example/bed.mp4",
		);
	});
});
