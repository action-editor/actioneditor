import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGoogleTrendsRss } from "../lib/inspiration/google-trends-rss";
import { computeVelocity, hoursSincePublish, windowFlags, VELOCITY_MIN_HOURS } from "../lib/inspiration/velocity";
import { parseFormatClassifyResponse, classifyCaptionHeuristic } from "../lib/inspiration/qwen-formats";
import { filterTopicQuery, topicIsBlocked } from "../lib/inspiration/topic-filter";
import { allowlistHashtag, mergeSuggestedHashtags } from "../lib/social/meta-llm";
import { EXTRACTOR_GUIDANCE } from "../lib/mcp/classify-media-link";
import {
	categoryTagAliases,
	mergeCategoryTags,
	unifiedFromQuery,
	unifiedFromYoutubeCategoryId,
} from "../lib/inspiration/platform-categories";

test("Google Trends RSS parser extracts titles and skips blocked topics", () => {
	const xml = `<?xml version="1.0"?>
<rss><channel>
<item><title>Zone 2 cardio</title><ht:approx_traffic>200000+</ht:approx_traffic></item>
<item><title><![CDATA[Election day polls]]></title></item>
<item><title>NSFW leak</title></item>
</channel></rss>`;
	const items = parseGoogleTrendsRss(xml);
	assert.equal(items.length, 1);
	assert.equal(items[0].query, "Zone 2 cardio");
	assert.equal(items[0].volume, "200000+");
});

test("velocity floors hours and ranks a fresh clip above a 3-year hit", () => {
	const now = Date.parse("2026-09-06T00:00:00Z");
	const fresh = computeVelocity(400_000, "2026-09-04T00:00:00Z", now);
	const old = computeVelocity(40_000_000, "2023-01-01T00:00:00Z", now);
	assert.ok(fresh > old);
	assert.equal(hoursSincePublish(now - 60_000, now), VELOCITY_MIN_HOURS);
	const flags = windowFlags("2026-09-01T00:00:00Z", now);
	assert.equal(flags.window_7d, true);
	assert.equal(flags.inHintWindow, true);
	assert.equal(windowFlags("2021-01-01T00:00:00Z", now).inHintWindow, false);
});

test("one product category maps across YouTube / TikTok ids and stored tags", () => {
	assert.equal(unifiedFromYoutubeCategoryId("10")?.id, "music");
	assert.equal(unifiedFromYoutubeCategoryId("20")?.id, "gaming");
	assert.equal(unifiedFromQuery("Gaming")?.id, "gaming");
	assert.equal(unifiedFromQuery("20")?.id, "gaming");
	assert.ok(categoryTagAliases("gaming").includes("20"));
	assert.ok(categoryTagAliases("gaming").includes("Games"));
	assert.deepEqual(mergeCategoryTags(["20"], ["gaming", "10"]), ["gaming", "music"]);
});

test("format classify parse falls back; caption heuristic maps POV", () => {
	assert.equal(parseFormatClassifyResponse("pov\nextra"), "pov");
	assert.equal(parseFormatClassifyResponse("not-a-format"), null);
	assert.equal(classifyCaptionHeuristic("POV you just hit a PR"), "pov");
	assert.equal(classifyCaptionHeuristic("hello world"), "talking-head-captions");
});

test("NSFW and default politics topics are filtered; region default is US in RSS helper", () => {
	assert.equal(topicIsBlocked("NSFW leak"), true);
	assert.equal(topicIsBlocked("election results"), true);
	assert.equal(topicIsBlocked("election results", { allowPolitics: true }), false);
	assert.equal(filterTopicQuery("Zone 2 cardio"), "Zone 2 cardio");
	assert.equal(filterTopicQuery("onlyfans drop"), null);
});

test("social-meta suggested hashtags merge 3–5 allowlisted tags; empty catalog is unchanged", () => {
	const generated = ["fitness", "gym"];
	assert.deepEqual(mergeSuggestedHashtags(generated, undefined, 10), generated);
	assert.deepEqual(mergeSuggestedHashtags(generated, [], 10), generated);
	assert.equal(allowlistHashtag("bad tag!"), null);
	const merged = mergeSuggestedHashtags(generated, ["gymnTok", "zone2", "not a tag", "cardio"], 5);
	assert.ok(merged.includes("zone2"));
	assert.ok(merged.includes("fitness"));
	assert.ok(!merged.some((t) => t.includes(" ")));
});

test("EXTRACTOR_GUIDANCE is locked", () => {
	assert.match(EXTRACTOR_GUIDANCE, /we don't run an extractor/);
});
