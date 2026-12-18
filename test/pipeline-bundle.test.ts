/**
 * Moving a pipeline (lib/pipeline/bundle): ids remapped, `local://` media
 * rewritten, vision rows written a whole still at a time, and a browser's
 * CLIP stills made into the server's look-alike windows.
 */
import assert from "node:assert/strict";
import { isServerLookModel, lookWindowsFromStills, visionChunks } from "@/lib/pipeline/bundle/vision-shape";
import type { WorkerFaceRow } from "@/lib/source/vision/types";
import { localWebSourcesOf, memoryWebStore, writeLocalWebSources } from "@/lib/local-web-sources/core";
import { readWebSources, webIdMapsFrom, webSelectionMap } from "@/lib/pipeline/bundle/web-sources";
import {
	brandImageUrlsIn,
	localBlobIdsIn,
	pipelineBundleZipName,
	readPipelineManifest,
	remapPipelineSettings,
	rewriteBrandImageUrls,
	rewriteLocalSrcs,
	templateIdsIn,
} from "@/lib/pipeline/bundle/format";

// Files and template slots move to their new ids; a file mapped to null is dropped; the rest stay.
{
	const settings = {
		keep: 1,
		selectedFiles: {
			"__local__::a": { provider: "Local", fileId: "a" },
			"__local__::gone": { provider: "Local", fileId: "gone" },
			"__shared_storage__::c": { provider: "SharedStorage", fileId: "c" },
		},
		bulkGenerate: {
			selectedGroupId: "g1",
			groups: [
				{ id: "g1", templatesByRatio: { "9:16": "local_x", "1:1": "acct-1" } },
				{ id: "f1", kind: "folder" },
			],
		},
	};
	const out = remapPipelineSettings(
		settings,
		new Map([
			["__local__::a", { key: "__shared_storage__::up-a", value: { provider: "SharedStorage", fileId: "up-a" } }],
			["__local__::gone", null],
		]),
		new Map([["local_x", "acct-2"]]),
	);
	assert.equal(out.keep, 1);
	assert.deepEqual(Object.keys(out.selectedFiles as object).sort(), ["__shared_storage__::c", "__shared_storage__::up-a"]);
	const groups = (out.bulkGenerate as { groups: Array<{ templatesByRatio?: Record<string, string> }> }).groups;
	assert.deepEqual(groups[0].templatesByRatio, { "9:16": "acct-2", "1:1": "acct-1" });
	assert.equal((out.bulkGenerate as { selectedGroupId: string }).selectedGroupId, "g1");
	assert.deepEqual(templateIdsIn(settings), ["local_x", "acct-1"]);
}

// `local://` media: found once each, rewritten where a URL is known, left alone where not.
{
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { src: "local://blob_1" } }, { asset: { src: "local://blob-2" } }, { asset: { src: "local://blob_1" } }] }] },
		merge: [{ find: "X", replace: '{"src":"local://blob_1"}' }],
	};
	assert.deepEqual(localBlobIdsIn(edit), ["blob_1", "blob-2"]);
	const out = rewriteLocalSrcs(edit, new Map([["blob_1", "https://cdn.example/a b.mp4?x=\"1\""]]));
	assert.equal(out.timeline.tracks[0].clips[0].asset.src, 'https://cdn.example/a b.mp4?x="1"');
	assert.equal(out.timeline.tracks[0].clips[1].asset.src, "local://blob-2");
	assert.ok(!localBlobIdsIn(out).includes("blob_1"));
}

// A manifest from another format, or a newer one, is refused with a sentence.
assert.throws(() => readPipelineManifest('{"format":"actioneditor.source-bundle","version":1}'), /not a pipeline/);
assert.throws(() => readPipelineManifest('{"format":"actioneditor.pipeline-bundle","version":99}'), /newer version/);
assert.equal(readPipelineManifest('{"format":"actioneditor.pipeline-bundle","version":1}').name, "Imported pipeline");
assert.equal(pipelineBundleZipName('My: show/"2"'), "My- show--2-.pipeline.actioneditor.zip");

// To review posts: a zip from before they travelled has none; each one is cleaned, and a
// video name that would reach out of its folder drops the post.
assert.deepEqual(readPipelineManifest('{"format":"actioneditor.pipeline-bundle","version":1}').posts, []);
{
	const posts = readPipelineManifest(
		JSON.stringify({
			format: "actioneditor.pipeline-bundle",
			version: 1,
			posts: [
				{ dir: "posts/1/", video: "Launch-9x16.mp4", title: "Launch", description: "d", hashtags: ["a", 3], status: "approved", templateId: "local_t1", ratioId: "9:16", durationSec: 12.5, createdAt: 1700000000000, extra: "x" },
				{ dir: "posts/2/", title: "No video", status: "sideways", videoLeftOut: "it is too large", durationSec: -1 },
				{ dir: "posts/3/", video: "../../pipeline.json", title: "Escape" },
				{ dir: "posts/4/", video: "a/b.mp4", title: "Nested" },
				{ title: "No folder" },
			],
		}),
	).posts;
	assert.equal(posts.length, 2);
	assert.deepEqual(posts[0], {
		dir: "posts/1/",
		video: "Launch-9x16.mp4",
		title: "Launch",
		description: "d",
		hashtags: ["a"],
		status: "approved",
		templateId: "local_t1",
		ratioId: "9:16",
		durationSec: 12.5,
		createdAt: 1700000000000,
	});
	assert.deepEqual(posts[1], { dir: "posts/2/", videoLeftOut: "it is too large", title: "No video", description: "", hashtags: [], status: "review", createdAt: 0 });
}

// Brand images: none in an older zip; only paths under brand/ are read; the guide's logo and
// watermark are listed once each and move to new addresses, the rest of the guide untouched.
{
	assert.deepEqual(readPipelineManifest('{"format":"actioneditor.pipeline-bundle","version":1}').brandImages, []);
	const images = readPipelineManifest(
		JSON.stringify({
			format: "actioneditor.pipeline-bundle",
			version: 1,
			brandImages: [
				{ path: "brand/1/image", url: "local://brand_a", name: "Logo", type: "image/png" },
				{ path: "../pipeline.json", url: "local://x", type: "" },
				{ path: "brand/2/image" },
			],
		}),
	).brandImages;
	assert.deepEqual(images.map((b) => b.url), ["local://brand_a"]);
	const settings = {
		keep: 1,
		brandGuide: { brandName: "Acme", logo: { url: "local://brand_a", name: "Logo" }, watermark: { url: "local://brand_a", opacity: 0.5 } },
	};
	assert.deepEqual(brandImageUrlsIn(settings), ["local://brand_a"]);
	assert.deepEqual(brandImageUrlsIn({ brandGuide: { logo: { url: "https://x/l.png" }, watermark: { url: "local://w" } } }), ["https://x/l.png", "local://w"]);
	assert.deepEqual(brandImageUrlsIn({}), []);
	const moved = rewriteBrandImageUrls(settings, new Map([["local://brand_a", "local://brand_b"]]));
	assert.deepEqual(moved, {
		keep: 1,
		brandGuide: { brandName: "Acme", logo: { url: "local://brand_b", name: "Logo" }, watermark: { url: "local://brand_b", opacity: 0.5 } },
	});
	assert.equal(rewriteBrandImageUrls(settings, new Map()), settings);
}

// Vision writes hold every row at a still: a write clears its times first.
{
	const box = { x: 0, y: 0, width: 1, height: 1 };
	const faces: WorkerFaceRow[] = [];
	for (let t = 0; t < 300; t++) {
		faces.push({ tSec: t, box, embedding: [1], frameWidth: 1, frameHeight: 1 });
		faces.push({ tSec: t, box, embedding: [2], frameWidth: 1, frameHeight: 1 });
	}
	const objects = [{ tSec: 5, label: "car", score: 0.9, box, frameWidth: 1, frameHeight: 1 }];
	const chunks = visionChunks({ provider: "SharedStorage", fileId: "f", durationSec: 300, faceModel: "auraface_v1" }, { faces, objects });
	assert.ok(chunks.length >= 2);
	const total = chunks.reduce((n, c) => n + (c.faces?.length ?? 0), 0);
	assert.equal(total, 600);
	const seen = new Map<number, number>();
	chunks.forEach((c, i) => {
		for (const r of [...(c.faces ?? []), ...(c.objects ?? [])]) {
			const was = seen.get(r.tSec);
			assert.ok(was === undefined || was === i, `still ${r.tSec} split across writes`);
			seen.set(r.tSec, i);
		}
	});
	assert.equal(chunks[0].faceModel, "auraface_v1");
	assert.equal(chunks.find((c) => c.objects?.length)?.objects?.[0].label, "car");
	assert.deepEqual(visionChunks({ provider: "p", fileId: "f" }, {}), []);
}

// CLIP stills → the server's windows: one per window, unit length, from the stills inside it.
{
	assert.ok(isServerLookModel("Xenova/clip-vit-base-patch32#shared-input"));
	assert.ok(isServerLookModel("clip_vit_b32"));
	assert.ok(!isServerLookModel("siglip"));
	const dim = 4;
	const times = [0, 1.5, 3, 4.5, 6, 7.5, 9];
	const embeddings: number[] = [];
	for (const t of times) embeddings.push(t < 5 ? 1 : 0, t < 5 ? 0 : 1, 0, 0);
	const spans = [0, 2.5, 5, 7.5].map((t0) => ({ t0, t1: t0 + 2.5 }));
	const windows = lookWindowsFromStills({ dim, times, embeddings }, spans);
	assert.equal(windows.length, spans.length);
	for (const w of windows) {
		const norm = Math.hypot(...w.embedding);
		assert.ok(Math.abs(norm - 1) < 1e-6);
	}
	assert.ok(windows[0].embedding[0] > 0.99);
	assert.ok(windows[windows.length - 1].embedding[1] > 0.99);
	assert.deepEqual(lookWindowsFromStills({ dim, times: [0], embeddings: [1] }, spans), []);
}

// Feeds and websites: what travels is checked field by field, and ticked items follow their new ids.
{
	const web = readWebSources({
		feeds: [
			{ id: "lrss_a", url: "https://x.test/feed", cadence: "weekly", items: [{ id: "lrssi_1", guid: "g1", status: "ingested" }, { id: "bad" }] },
			{ url: "https://no-id.test/feed" },
		],
		sites: [{ id: "lweb_s", url: "https://x.test", mode: "nonsense", pages: [{ id: "lwebp_1", url: "https://x.test/a", assets: [{ kind: "video", url: "https://x.test/a.mp4" }, { kind: "pdf", url: "u" }] }] }],
	});
	assert.equal(web.feeds.length, 1);
	assert.equal(web.feeds[0].items.length, 1);
	assert.equal(web.feeds[0].cadence, "weekly");
	assert.equal(web.sites[0].mode, "pages");
	assert.equal(web.sites[0].pages[0].assets.length, 1);
	assert.deepEqual(readWebSources(null), { feeds: [], sites: [] });

	const settings = {
		selectedFiles: {
			"rss:lrss_a::lrssi_1": { provider: "Rss", sourceId: "rss:lrss_a", fileId: "lrssi_1", url: "https://x.test/1.mp4" },
			"rss:lrss_a::lrssi_1:text": { provider: "Rss", sourceId: "rss:lrss_a", fileId: "lrssi_1:text" },
			"web:lweb_s::lwebp_1:media:abc": { provider: "Website", sourceId: "web:lweb_s", fileId: "lwebp_1:media:abc" },
			"rss:lrss_gone::lrssi_9": { provider: "Rss", sourceId: "rss:lrss_gone", fileId: "lrssi_9" },
			"__local__::f": { provider: "Local", sourceId: "__local__", fileId: "f" },
		},
	};
	const map = webSelectionMap(settings, webIdMapsFrom({ feeds: [["lrss_a", "F"]], items: [["lrssi_1", "I"]], sites: [["lweb_s", "S"]], pages: [["lwebp_1", "P"]] }));
	assert.equal(map.get("rss:lrss_a::lrssi_1")?.key, "rss:F::I");
	assert.equal(map.get("rss:lrss_a::lrssi_1")?.value.url, "https://x.test/1.mp4");
	assert.equal(map.get("rss:lrss_a::lrssi_1:text")?.key, "rss:F::I:text");
	assert.equal(map.get("web:lweb_s::lwebp_1:media:abc")?.key, "web:S::P:media:abc");
	assert.equal(map.get("rss:lrss_gone::lrssi_9"), null);
	assert.equal(map.has("__local__::f"), false);
	const out = remapPipelineSettings(settings, map, new Map());
	assert.deepEqual(Object.keys(out.selectedFiles as object).sort(), ["__local__::f", "rss:F::I", "rss:F::I:text", "web:S::P:media:abc"]);
}

// In a browser: every kept item comes back under a new id, old ones too, and a media copy follows its file.
void (async () => {
	let n = 0;
	const deps = { store: memoryWebStore(), fetchDoc: async () => ({ ok: false as const, error: "offline" }), newId: (p: string) => `${p}${++n}`, now: () => new Date("2026-11-24T00:00:00Z") } as never;
	const web = readWebSources({
		feeds: [
			{
				id: "old_feed",
				url: "https://x.test/feed",
				firstSyncAt: "2026-01-01T00:00:00Z",
				lastSeenPublishedAt: "2026-11-01T00:00:00Z",
				items: [
					{ id: "old_i1", guid: "g-2025", status: "ingested", publishedAt: "2025-03-01T00:00:00Z", bodyText: "from last year", localFileId: "f-old" },
					{ id: "old_i2", guid: "g-new", status: "skipped_history", localFileId: "f-missing" },
				],
			},
		],
		sites: [{ id: "old_site", url: "https://x.test", mode: "pages", pages: [{ id: "old_p", url: "https://x.test/a", bodyText: "Page", status: "ingested", assets: [] }] }],
	});
	const ids = await writeLocalWebSources(deps, "lpipe_1", web, new Map([["f-old", "f-new"]]));
	assert.equal(ids.items.length, 2);
	const back = await localWebSourcesOf(deps, "lpipe_1");
	assert.equal(back.feeds.length, 1);
	assert.equal(back.feeds[0].firstSyncAt, "2026-01-01T00:00:00Z");
	const old = back.feeds[0].items.find((i) => i.guid === "g-2025");
	assert.equal(old?.bodyText, "from last year");
	assert.equal(old?.localFileId, "f-new");
	assert.equal(back.feeds[0].items.find((i) => i.guid === "g-new")?.localFileId, undefined);
	assert.equal(back.sites[0].pages[0].bodyText, "Page");
	assert.deepEqual(await localWebSourcesOf(deps, "other"), { feeds: [], sites: [] });
})().then(
	() => console.log("pipeline-bundle: ok"),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
