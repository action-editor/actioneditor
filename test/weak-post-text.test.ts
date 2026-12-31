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
import { shownWordsGrounding } from "../lib/pipeline/agent/silent-copy";
import { readCopy, setLayer, writeCopy } from "../lib/posting/copy";
import { generateSocialMeta } from "../lib/social/meta-llm";
import { groundingForReviewClip } from "../lib/social/review-grounding";
import { prepareSocialMetaJob, saveSocialMetaJob } from "../lib/social/social-job-data";
import { ACCOUNT_EDITOR_HOST, setEditorHost } from "../packages/editor-host";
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

const TEMPLATE = "11111111-2222-4333-8444-555555555555";
/** The row's own copy of a template made by hand: its words are text clips on the timeline, one after the other. */
const typed = (texts: string[], over: Row = {}, track: Row = {}): Row => ({
	id: TEMPLATE,
	user_id: "u1",
	pipeline_id: "p1",
	is_builtin: false,
	edit: {
		merge: [],
		timeline: {
			// The top track is the last text, as an editor that adds tracks on top saves them.
			tracks: texts.map((text, i) => ({ clips: [{ start: i * 4, length: 4, asset: { type: "text", text }, openreelTrack: { id: `t${i}`, name: `Text ${i}`, ...track } }] })).reverse(),
		},
	},
	...over,
});
const COFFEE = ["Better coffee at home", "Grind the beans right before you brew", "Weigh the coffee every time"];

function clip(item: Row = {}, groups: Row[] = [], templates: Row[] = []) {
	const db = fakeTables({
		shotstack_templates: templates,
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
	return { db, row, write, prompts, autoPost, placed, meta: () => row.social_meta as Row };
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

test("a video spoken in Japanese is written from what is said, though its transcript has no spaces", async () => {
	const c = clip({ social_meta: { transcript: "今日は動画編集の方法を紹介します。まず素材をタイムラインに並べます。" } });
	const done = await c.write();
	assert.deepEqual([done.groundedIn, done.lowConfidence], ["clip", undefined]);
	assert.match(c.prompts.join("\n"), /まず素材をタイムラインに並べます/);
	assert.equal((await c.autoPost()).status, "placed");

	for (const madeUp of ["ご視聴ありがとうございました", "字幕by索兰娅", "我看你不太好".repeat(5)]) {
		const music = clip({ social_meta: { transcript: madeUp } });
		assert.equal((await music.write()).groundedIn, "none", `what speech recognition makes of music: ${madeUp}`);
		assert.notEqual((await music.autoPost()).status, "placed", madeUp);
	}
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

test("text of a silent video made on the timeline is written from the words it shows, and is good enough to post", async () => {
	const c = clip({ template_id: TEMPLATE }, [], [typed(COFFEE)]);
	const done = await c.write();
	assert.deepEqual([done.groundedIn, done.lowConfidence], ["idea", undefined]);
	assert.match(c.prompts.join("\n"), /Better coffee at home\. Grind the beans right before you brew\. Weigh the coffee every time\./, "in the order it shows them");
	assert.doesNotMatch(c.prompts.join("\n"), /row 1/i);
	assert.equal((await c.autoPost()).status, "placed");

	// A title says what it is about, its words what it says: together they are enough.
	const titled = clip({ template_id: TEMPLATE, clip_title: "Three coffee mistakes to stop making" }, [], [typed(COFFEE)]);
	assert.equal((await titled.write()).lowConfidence, undefined);
	assert.match(titled.prompts.join("\n"), /Three coffee mistakes to stop making\. Better coffee at home\./);
});

test("each video of a table is written from its own words, not from the slides all of them were planned with", async () => {
	const plan = slides("mine", ["Your headline here for every single row", "And the same body text for all of them"]);
	const c = clip({ template_id: TEMPLATE }, [plan], [typed(COFFEE)]);
	await c.write();
	assert.match(c.prompts.join("\n"), /Grind the beans/);
	assert.doesNotMatch(c.prompts.join("\n"), /Your headline here/);

	const gone = clip({ template_id: TEMPLATE }, [plan]);
	assert.equal((await gone.write()).lowConfidence, undefined, "its template is gone: the plan is still there");
	assert.match(gone.prompts.join("\n"), /Your headline here/);
});

test("words that say little, only ask for a follow or lie over a recording wait for a person", async () => {
	const weak = async (texts: string[], item: Row = {}, track: Row = {}) => {
		const c = clip({ template_id: TEMPLATE, ...item }, [], [typed(texts, {}, track)]);
		const done = await c.write();
		assert.equal(done.lowConfidence, true, texts.join(" | "));
		assert.equal((await c.autoPost()).status, "left");
		return [done.groundedIn, c.prompts.length > 0];
	};
	assert.deepEqual(await weak(["Weigh it"]), ["idea", true]);
	assert.deepEqual(await weak(["Follow for more coffee videos like this one every single week"]), ["none", false], "a call to action is not what a video is about");
	assert.deepEqual(await weak(COFFEE, {}, { hidden: true }), ["none", false], "a hidden track shows nothing");
	const recorded = { social_meta: { noSpeech: true, group_id: "mine", render_check: { expectsFootage: true } } };
	assert.deepEqual(await weak(COFFEE, recorded), ["idea", true], "someone most likely speaks in it, and nobody could read what");
});

test("a video's words are read only from a template its owner may open", async () => {
	const written = async (template: Row) => {
		const c = clip({ template_id: TEMPLATE }, [], [typed(COFFEE, template)]);
		return (await c.write()).groundedIn;
	};
	assert.equal(await written({ user_id: "u2", pipeline_id: "p2" }), "none", "someone else's, named by a page");
	assert.equal(await written({ user_id: "u2", pipeline_id: null }), "none");
	assert.equal(await written({ user_id: "u2" }), "idea", "a colleague's, made for this pipeline");
	assert.equal(await written({ user_id: "u2", pipeline_id: null, is_builtin: true }), "idea");
});

test("a request is not what a video is about, and a step of a how-to is", () => {
	const weigh = (...texts: string[]) => {
		const found = shownWordsGrounding(texts, { ctaLine: "Follow for more" });
		return found === null ? "nothing" : found.lowConfidence ? "little" : "enough";
	};
	for (const ask of [
		"Follow for more coffee videos like this one every single week",
		"Follow!",
		"Please like and share this with someone who needs better coffee today",
		"Like this? Share it. Tag a friend who burns the beans every morning.",
		"Now tap the link below to shop our new spring collection today",
		"Visit shop.example.com, or book now",
		"So comment COFFEE and we send you the whole list for free",
	]) {
		assert.equal(weigh(ask), "nothing", ask);
	}
	for (const tip of [
		"Follow these three steps to brew better coffee at home",
		"Click Export, pick MP4 and wait until the file is saved",
		"Share your screen in two clicks without installing anything new",
		"Visit Rome in three days without queueing for a single museum",
		"Like espresso? Then grind much finer than the bag tells you",
		// All of it in one text box, as a last slide often is.
		"Grind the beans right before you brew. Weigh the coffee every time. Follow for more",
		"Grind the beans right before you brew and weigh the coffee, follow for more",
	]) {
		assert.equal(weigh(tip), "enough", tip);
	}
	assert.equal(weigh("Better coffee.", "Follow for more"), "little");
	assert.equal(weigh("Follow", "for more"), "nothing", "the pipeline's own, over two texts");
});

test("the words on a video: the pipeline's own call to action does not count, and scripts without spaces do", () => {
	const cta = "Reserva hoy tu mesa y prueba el nuevo café de la casa";
	assert.equal(shownWordsGrounding([`¡${cta}!`], { ctaLine: cta }), null);
	const both = shownWordsGrounding([...COFFEE, cta], { ctaLine: cta });
	assert.deepEqual([both?.lowConfidence, both?.text.endsWith(`${cta}.`)], [false, true], "it is said, and not what makes it enough");
	assert.equal(shownWordsGrounding(["コーヒー豆は淹れる直前に挽く", "お湯は沸騰させない"])?.lowConfidence, false);
	assert.equal(shownWordsGrounding(["新しいコーヒー"])?.lowConfidence, true);
	assert.equal(shownWordsGrounding(["बेहतर कॉफ़ी घर पर"])?.lowConfidence, true, "four words, whatever vowel signs they carry");
	assert.equal(shownWordsGrounding(["https://cdn.example.com/a.png", "#ff8800", "12"]), null);
	assert.equal(shownWordsGrounding(["Better coffee at home!", "Is it the grinder?"], { idea: "Better coffee at home" })?.text, "Better coffee at home. Is it the grinder?");
	assert.ok((shownWordsGrounding(Array.from({ length: 900 }, (_, i) => `Line number ${i}`))?.text.length ?? 0) <= 4000);
});

test("the buttons in To review write from the same words, and a guest's page asks no server", async () => {
	const fetchBefore = globalThis.fetch;
	const asked: string[] = [];
	let answer: Row | null = typed(COFFEE);
	globalThis.fetch = (async (url: unknown) => {
		asked.push(String(url));
		return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 });
	}) as typeof fetch;
	try {
		const silent = { clip_title: "row 1 · 9:16", template_id: TEMPLATE, social_meta: { transcript: "" } };
		const found = await groundingForReviewClip(silent);
		assert.deepEqual([found.basis, found.lowConfidence], ["idea", false]);
		assert.match(found.text, /Weigh the coffee every time/);
		assert.deepEqual(asked, [`/api/editor/shotstack-templates/${TEMPLATE}`]);

		const spoken = { ...silent, social_meta: { transcript: "So where do you get your coffee? The corner place, always the corner place." } };
		assert.equal((await groundingForReviewClip(spoken)).basis, "clip");
		assert.equal(asked.length, 1, "what is said needs no template");

		answer = null;
		assert.equal((await groundingForReviewClip(silent)).basis, "none", "gone, or not this account's");
		assert.equal((await groundingForReviewClip({ ...silent, template_id: null })).basis, "none");
		assert.equal(asked.length, 2);

		setEditorHost({ ...ACCOUNT_EDITOR_HOST, kind: "guest", libraries: { account: false } });
		assert.equal((await groundingForReviewClip(silent)).basis, "none");
		assert.equal(asked.length, 2);
	} finally {
		setEditorHost(ACCOUNT_EDITOR_HOST);
		globalThis.fetch = fetchBefore;
	}
});

test("text that was not saved is not answered as written: the video is gone, or the database did not take it", async () => {
	const title = { clip_title: "Three coffee mistakes to stop making" };
	const kept = clip(title);
	assert.deepEqual((await kept.write()).written, ["youtube"]);
	const gone = clip(title);
	const job = await prepareSocialMetaJob(gone.db.client, "u1", { queueItemId: "q1", platforms: ["youtube"] });
	const text = { platforms: [{ platform: "youtube", title: "T", description: "D", tags: [] }], generated_by: "m" };
	gone.db.tables.pipeline_queue.length = 0;
	await assert.rejects(saveSocialMetaJob(gone.db.client, "u1", job, text), /^Error: The video was deleted before its copy was saved\.$/);
	const busy = clip(title);
	const from = busy.db.client.from;
	busy.db.client.from = (table: string) => {
		const q = from(table);
		q.update = () => {
			const failed: Row = {};
			for (const m of ["eq", "select"]) failed[m] = () => failed;
			// biome-ignore lint/suspicious/noThenProperty: a query is awaited
			failed.then = (done: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: "statement timeout" } }).then(done);
			return failed;
		};
		return q;
	};
	await assert.rejects(busy.write(), /^Error: The copy could not be saved: statement timeout$/);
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
