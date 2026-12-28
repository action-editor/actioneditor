/**
 * What is sent to HighLevel must not change when the payload builder is split
 * into core's resolvePost and HighLevel's mapping.
 * The golden file was recorded from the single function before the split. Changed
 * since, on TikTok only: what nobody chose is sent as the review card shows it
 * (comments, duets and stitches allowed), and a video only its owner sees
 * carries no disclosure.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildGhlPayloadForAccount } from "../lib/pipeline/ghl-sync";
import { writeCopy } from "../lib/posting/copy";
import { resolvePost } from "../lib/posting/resolve-post";
import { payloadCases } from "./fixtures/post-payload-cases";

const golden = JSON.parse(readFileSync(new URL("./fixtures/highlevel-payload-golden.json", import.meta.url), "utf8")) as Record<
	string,
	{ payload: unknown; readded: string[][] }
>;

test("every recorded HighLevel payload is unchanged", () => {
	const warn = console.warn;
	console.warn = () => {};
	try {
		const cases = payloadCases();
		assert.equal(cases.length, Object.keys(golden).length);
		for (const c of cases) {
			const readded: string[][] = [];
			const payload = buildGhlPayloadForAccount(
				c.item,
				c.ghlAccountId,
				c.platform,
				c.platformSettings,
				c.accountOverride,
				c.localAccountId,
				c.rules ? { requiredTextRules: c.rules, onReadded: (t) => readded.push(t) } : undefined,
			);
			assert.deepEqual(JSON.parse(JSON.stringify({ payload, readded })), golden[c.name], c.name);
		}
	} finally {
		console.warn = warn;
	}
});

test("a resolved post never has an empty title, and keeps the body apart from its hashtag line", () => {
	for (const c of payloadCases()) {
		const post = resolvePost(c.item, c.platform, c.platformSettings, c.accountOverride, c.localAccountId, {
			requiredTextRules: c.rules,
		});
		assert.ok(post.title.length > 0, c.name);
		assert.ok(post.caption.startsWith(post.text), c.name);
		for (const tag of post.hashtags) assert.ok(/^#\S+$/.test(tag), `${c.name}: ${tag}`);
	}
});

test("a hashtag the caption already has is not posted twice", () => {
	const posted = (caption: string, hashtags: string[]) =>
		resolvePost({ id: "q1", social_meta: writeCopy({}, { general: { title: "T", caption, hashtags } }) } as never, "youtube", {}).caption;
	assert.equal(posted("Try it.\n#VideoEditor #OpenSource", ["opensource", "actioneditor", "videoeditor"]), "Try it.\n#VideoEditor #OpenSource\n\n#actioneditor");
	assert.equal(posted("Try it. #OpenSource", ["OpenSource"]), "Try it. #OpenSource");
	assert.equal(posted("Try it. #OpenSourceEditor", ["OpenSource"]), "Try it. #OpenSourceEditor\n\n#OpenSource");
	assert.equal(posted("देखिए #हिन्दी", ["हिन्दी", "वीडियो"]), "देखिए #हिन्दी\n\n#वीडियो");
});
