/**
 * Post text written with too little to go on, from the text job to auto post. On 2026-12-26 a video
 * without speech was scheduled by itself as "Row 1: Short Clip With a Quick Call to Follow for More
 * Videos": its pipeline's call to action was taken for its content, and nothing asked how the text
 * came about. The job here is the real one, over tables in memory and a stand-in model.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runWithLlmComplete } from "../lib/llm/complete-slot";
import { type AutoPostActions, autoPostAfterJob } from "../lib/pipeline/agent/auto-post";
import { readCopy, setLayer, writeCopy } from "../lib/posting/copy";
import { generateSocialMeta } from "../lib/social/meta-llm";
import { prepareSocialMetaJob, saveSocialMetaJob } from "../lib/social/social-job-data";
import { fakeTables } from "./helpers/fake-tables";

type Row = Record<string, unknown>;
const VIDEO = "https://cdn.example.com/v1.mp4";

/** A video template made of slides, as an Auto run plans them. */
const slides = (id: string, headings: string[]) => ({
	id,
	name: id,
	templatesByRatio: { "9:16": "t1" },
	componentScenes: [{ kind: "slide", expand: { plannedSlides: headings.map((heading) => ({ heading, body: "", narration: "" })) } }],
});

function clip(item: Row = {}, groups: Row[] = []) {
	const db = fakeTables({
		pipeline_queue: [
			{
				id: "q1",
				user_id: "u1",
				pipeline_id: "p1",
				status: "reviewing",
				clip_title: "row 1 · 9:16",
				clip_reason: null,
				start_sec: 0,
				end_sec: 20,
				source_video_url: VIDEO,
				trimmed_video_url: VIDEO,
				social_meta: { transcript: "", noSpeech: true, group_id: "mine", row_index: 0 },
				qc: { pass: true, jobId: "check" },
				...item,
			},
		],
		pipeline_configs: [
			{
				id: "p1",
				user_id: "u1",
				generation_settings: {
					publishingProfiles: [{ scope: "account", accountId: "on", platform: "youtube", post: true }],
					agent: { posting: { publish: "next_slot", autoApprove: true, slots: [{ hour: 9 }], activeDays: [1], timezone: "UTC" } },
					bulkGenerate: { groups },
				},
			},
		],
		mcp_jobs: [
			{ id: "text", user_id: "u1", tool: "generate_social_meta", status: "done", args: { queueItemId: "q1" } },
			{ id: "check", user_id: "u1", tool: "queue_qc_render", status: "done", args: { queueItemId: "q1", videoUrl: VIDEO } },
		],
	});
	const row = db.tables.pipeline_queue[0];
	const prompts: string[] = [];
	/** The text job, answered by a model that writes `says` into every field. */
	const write = async (says = "A headline the model wrote") => {
		const prepared = await prepareSocialMetaJob(db.client, "u1", { queueItemId: "q1", platforms: ["youtube"] });
		const meta = await runWithLlmComplete(async (prompt) => (prompts.push(prompt), says), 8192, () => generateSocialMeta(prepared.options));
		return saveSocialMetaJob(db.client, "u1", prepared, meta as unknown as Row);
	};
	const placed: string[] = [];
	const actions: AutoPostActions = {
		postNow: async () => void placed.push("now"),
		nextSlot: async () => void placed.push("slot"),
		scheduleAt: async () => void placed.push("at"),
	};
	const autoPost = () => autoPostAfterJob(db.client, { tool: "generate_social_meta", userId: "u1", args: { queueItemId: "q1" } }, actions);
	return { row, write, prompts, autoPost, placed, meta: () => row.social_meta as Row };
}

test("a video with nothing to write about gets no made-up text, and waits for a person", async () => {
	const c = clip();
	const done = await c.write();
	assert.deepEqual(c.prompts, [], "no model is asked to write about a call to action");
	assert.deepEqual([done.groundedIn, done.lowConfidence], ["none", true]);
	assert.equal(readCopy(c.meta()).general.caption, undefined);
	assert.doesNotMatch(JSON.stringify(c.meta()), /Follow/i);

	assert.equal((await c.autoPost()).status, "left");
	assert.deepEqual([c.placed, c.row.status], [[], "reviewing"]);
});

test("text written from a clip idea's title alone is stored as weak and is not posted by itself", async () => {
	const c = clip({ clip_title: "Three coffee mistakes to stop making" });
	const done = await c.write();
	assert.equal(done.lowConfidence, true);
	assert.equal(readCopy(c.meta()).general.title, "A headline the model wrote");
	assert.deepEqual(await c.autoPost(), { status: "left", reason: "its text was written with too little to go on" });
	assert.deepEqual([c.placed, c.row.status], [[], "reviewing"]);

	// Someone reads it and writes General: now it is theirs.
	c.row.social_meta = writeCopy(c.meta(), setLayer(readCopy(c.meta()), { layer: "general" }, { title: "Mine", caption: "What I want to say", by: "person" }));
	assert.equal((await c.autoPost()).status, "placed");
	assert.deepEqual(c.placed, ["slot"]);
});

test("text of a silent video made of slides is written from its own slides, and is good enough to post", async () => {
	const own = slides("mine", ["Grind the beans right before you brew", "Water just off the boil, never boiling", "Weigh the coffee every time"]);
	const other = slides("another", ["Mortgage rates fell again this week for first-time buyers"]);
	const c = clip({}, [other, own]);
	const done = await c.write();
	assert.equal(done.lowConfidence, undefined);
	assert.match(c.prompts.join("\n"), /Grind the beans right before you brew/);
	assert.doesNotMatch(c.prompts.join("\n"), /Mortgage/, "never another template's slides");
	assert.equal((await c.autoPost()).status, "placed");

	const elsewhere = clip({ social_meta: { noSpeech: true, group_id: "gone" } }, [other]);
	assert.equal((await elsewhere.write()).groundedIn, "none", "its own template is gone: not the first one there is");

	const short = clip({}, [slides("mine", ["Weigh it"])]);
	assert.equal((await short.write()).lowConfidence, true, "two words are little to go on");
	assert.equal((await short.autoPost()).status, "left");
});

test("a later try that finds nothing keeps the text that was there; one with speech behind it clears the mark", async () => {
	const c = clip({ clip_title: "Three coffee mistakes to stop making" });
	await c.write("First text");
	c.row.clip_title = "row 1 · 9:16";
	await c.write("Never asked for");
	assert.equal(readCopy(c.meta()).general.title, "First text");
	assert.equal(c.meta().low_confidence, true, "and it is still weak");

	c.row.social_meta = { ...c.meta(), noSpeech: false, transcript: "So where do you get your coffee? The corner place, always the corner place." };
	const done = await c.write("The coffee argument");
	assert.equal(done.lowConfidence, undefined);
	assert.equal(readCopy(c.meta()).general.title, "The coffee argument");
	assert.deepEqual([c.meta().low_confidence, c.meta().grounding_note], [undefined, undefined]);
	assert.equal((await c.autoPost()).status, "placed");
});
