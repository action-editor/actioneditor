/**
 * A video of a plan's idea: the script Claude writes and people change, whose key pays for it, and the
 * template it becomes, with captions, pictures and voice on tracks of their own.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { GET, PATCH, POST } from "../app/api/plan/[planId]/scripts/route";
import { draftOf, hasVideo, type IdeaDraft, imageOf, readDraft, soundIn, spokenTimes, tagsIn, videoOf, workLeft } from "../lib/business/idea-video";
import { wordsInCaptions } from "@/lib/pipeline/agent/karaoke";
import { type IdeaToWrite, scriptPrompt, scriptsIn } from "../lib/business/idea-video-ask";
import { GAP, ideaEdit, SLOWEST } from "../lib/business/idea-video-edit";
import type { IdeaVideos } from "../lib/business/idea-video-store";
import { captionMetaKey } from "../lib/caption/srt";
import { seal } from "../lib/credentials/seal";
import { saveOwnKey } from "../lib/llm/own-keys";
import { shotstackToOpenReel } from "../lib/template/converter";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OTHER, OWNER, PIPELINE, planWorld, useSite, VIEWER } from "./helpers/plan-world";

const OPENING = "Two vegetables, both called kale";
const shot = (n: number) => ({ line: `Line number ${n}, said slowly.`, prompt: `A kale leaf, picture ${n}`, motion: "Leaves sway" });
const script = (idea: number, shots = 6) => ({ idea, shots: Array.from({ length: shots }, (_, i) => shot(i + 1)), title: "Kale", caption: "Two kales.\n\nWhich one?", hashtags: ["#kale", "garden food", "kale"] });

let db: FakeTables;
let asked: Array<{ key: string; body: Record<string, unknown> }>;
let reply: unknown;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	asked = [];
	reply = { videos: [script(1)] };
	restore = useSite(
		() => db,
		async (request) => {
			if (request.url.includes("/v1/models")) return Response.json({ data: [{ id: "claude-opus-9", type: "model" }] });
			asked.push({ key: request.headers.get("x-api-key") ?? "", body: (await request.json()) as Record<string, unknown> });
			return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } });
		},
	);
	// Sealing needs the site's settings, which are there from here on.
	const report = { summary: "Film the garden.", audience: "home growers", reviews: [], ideas: [{ opening: OPENING, style: "Hold both up", format: "", platform: "tiktok", why: "They grow both", sourceUrl: "" }], rules: [], ownPosts: [], marketPosts: [], watch: [] };
	Object.assign(db.tables, {
		idea_videos: [],
		provider_usage: [],
		site_ai: [{ id: true, sealed_key: seal("site-ai", "anthropic", "sk-ant-site-0123456789abcdefghij"), model: "claude-opus-9", profiles_on: false, accounts_on: false, plans_on: false, free_plans_on: true, monthly_limit: 200 }],
		plan_research: [{ page_id: CLIENT_PAGE, website: "https://garden.example", accounts: [], goals: [], industry: null, area: "world", offered: [], chosen: [], words: "", made_for: null, report, made_at: "2026-12-29T00:00:00Z", started_at: null }],
	});
});
afterEach(() => restore());

async function scripts(who: string | null, method: "GET" | "POST" | "PATCH", body?: unknown): Promise<{ status: number; body: IdeaVideos & { problem?: string; error?: string } }> {
	const { status, body: got } = await ask({ GET, POST, PATCH }[method], method, { planId: "jane-homes" }, who, body);
	return { status, body: got as never };
}

test("only who may change the plan sees its scripts, and only an idea of the plan has one", async () => {
	for (const who of [null, OTHER, VIEWER]) assert.notEqual((await scripts(who, "GET")).status, 200);
	const got = (await scripts(EDITOR, "GET")).body;
	assert.deepEqual(got, { drafts: {}, key: null, pipelineId: PIPELINE });
	const visiting = await scripts(OWNER, "GET");
	assert.deepEqual([visiting.status, visiting.body.pipelineId], [200, null], "the site's owner reads the scripts, and has no pipeline of theirs to make a video on");
	const draft = draftOf(scriptsIn({ videos: [script(1)] }, [{ opening: OPENING, style: "" }], 30).get(OPENING) as never, 30);
	assert.equal((await scripts(EDITOR, "PATCH", { opening: "Something else", draft })).status, 400);
	assert.equal((await scripts(EDITOR, "PATCH", { opening: OPENING, draft: { shots: [] } })).status, 400);
	assert.equal((await scripts(EDITOR, "PATCH", { opening: OPENING, draft: { ...draft, voice: "af_heart" } })).status, 200);
	assert.equal((await scripts(MAKER, "GET")).body.drafts[OPENING].voice, "af_heart");
});

test("the script is written on the person's own key, on the site's for who had the free plan, and not without either", async () => {
	const none = await scripts(EDITOR, "POST", { opening: OPENING, locale: "en" });
	assert.deepEqual([none.status, none.body.problem], [409, "key"]);
	assert.equal(asked.length, 0);

	(db.tables.users.find((u) => u.id === MAKER) as Record<string, unknown>).free_plan_at = "2026-12-29T00:00:00Z";
	const free = (await scripts(MAKER, "POST", { opening: OPENING, length: 30, locale: "es" })).body;
	assert.equal(free.key, "free");
	assert.equal(asked[0].key, "sk-ant-site-0123456789abcdefghij");
	assert.equal("tools" in asked[0].body, false, "it looks nothing up");
	assert.match(JSON.stringify(asked[0].body.messages), /in Spanish/);
	assert.deepEqual(free.drafts[OPENING].shots.map((s) => s.move), ["ai", "camera", "camera", "camera", "camera", "camera"]);
	assert.deepEqual(free.drafts[OPENING].post, { title: "Kale", caption: "Two kales.\n\nWhich one?", hashtags: ["kale", "gardenfood"] });

	await saveOwnKey(db.client, EDITOR, "anthropic", "sk-ant-own-0123456789abcdefghij");
	const own = await scripts(EDITOR, "POST", { opening: OPENING, locale: "en" });
	assert.deepEqual([own.body.key, asked.at(-1)?.key], ["own", "sk-ant-own-0123456789abcdefghij"]);
});

test("asked for all, only ideas without a script get one; asked for one, it takes the place of the old and keeps the settings", async () => {
	db.tables.users.forEach((u) => Object.assign(u, u.id === MAKER ? { free_plan_at: "2026-12-29T00:00:00Z" } : {}));
	await scripts(MAKER, "POST", { locale: "en" });
	assert.equal(asked.length, 1);
	const first = (await scripts(MAKER, "GET")).body.drafts[OPENING];
	await scripts(MAKER, "PATCH", { opening: OPENING, draft: { ...first, ratio: "1:1", voice: "am_adam" } });
	await scripts(MAKER, "POST", { locale: "en" });
	assert.equal(asked.length, 1, "nothing left to write");
	reply = { videos: [script(1, 3)] };
	const again = (await scripts(MAKER, "POST", { opening: OPENING, length: 15, locale: "en" })).body.drafts[OPENING];
	assert.deepEqual([again.length, again.shots.length, again.ratio, again.voice], [15, 3, "1:1", "am_adam"]);
	reply = { videos: [{ ...script(1), shots: [{ line: "x", prompt: "", motion: "" }] }] };
	assert.equal((await scripts(MAKER, "POST", { opening: OPENING, locale: "en" })).status, 502, "half a script is none");
	assert.equal((await scripts(MAKER, "GET")).body.drafts[OPENING].shots.length, 3);
});

test("the question holds only what the plan says, and asks for one line every five seconds", () => {
	const ideas: IdeaToWrite[] = [{ opening: OPENING, style: "Hold both up", why: "They grow both", platform: "tiktok" }];
	const words = scriptPrompt(ideas, { name: "garden", website: "", report: null, length: 60, language: "English" });
	assert.match(words, /exactly 12\./);
	assert.match(words, /1: "Two vegetables, both called kale"; Hold both up \(They grow both\) For tiktok\./);
});

test("a draft from anywhere is checked, and says what is still to be made", () => {
	assert.equal(readDraft(null), null);
	assert.equal(readDraft({ shots: [{ prompt: "no line" }] }), null);
	const bad = readDraft({ length: 7, ratio: "4:5", shots: [{ line: " Hi  there ", prompt: "P", move: "fly", image: { url: "javascript:x", of: "" } }] }) as IdeaDraft;
	assert.deepEqual([bad.length, bad.ratio, bad.captions, bad.shots[0]], [30, "9:16", "default", { line: "Hi there", prompt: "P", motion: "", move: "camera" }]);
	assert.deepEqual(tagsIn("#a, b  #a"), ["a", "b"]);

	const one = { ...bad, shots: [{ ...bad.shots[0], move: "ai" as const }] };
	assert.deepEqual(workLeft(one), { images: 1, videos: 1, gpuMinutes: 1.3, waitMinutes: 4 });
	const drawn = { ...one.shots[0], image: { url: "https://f.example/a.png", of: imageOf(one.shots[0], "9:16") } };
	const moving = { ...drawn, video: { url: "https://f.example/a.mp4", of: videoOf(drawn), seconds: 5 } };
	assert.deepEqual(workLeft({ ...one, shots: [moving] }).images + workLeft({ ...one, shots: [moving] }).videos, 0);
	assert.equal(hasVideo({ ...moving, prompt: "Another" }, "9:16"), false, "another prompt is another picture and clip");
	assert.equal(hasVideo(moving, "16:9"), false);
});

test("the words of a line fill its time in order, with a rest at a full stop", () => {
	const words = spokenTimes("Hi. Tomatoes, now", 3);
	assert.deepEqual(words.map((w) => w.text), ["Hi.", "Tomatoes,", "now"]);
	assert.ok(words[1].start - words[0].end > words[2].start - words[1].end);
	assert.ok(words[1].end - words[1].start > words[0].end - words[0].start);
	assert.ok(Math.abs(words[2].end - 3) < 1e-9);
	assert.deepEqual(spokenTimes("", 3), []);
});

test("the words follow the voice: its pauses are found in the sound, and no word is said in one", () => {
	const rate = 1000;
	const voice = new Float32Array(4000).map((_, i) => ((i >= 300 && i < 1300) || (i >= 1700 && i < 3300) ? Math.sin(i) * 0.5 : 0.001));
	const parts = soundIn(voice, rate);
	assert.deepEqual(parts.map((p) => [p.start, p.end]), [[0.3, 1.3], [1.7, 3.3]]);
	assert.deepEqual(soundIn(new Float32Array(100), rate), []);

	const phrases = spokenTimes("Both called kale. Which would you grow?", 4, parts);
	assert.deepEqual([phrases[0].start, phrases[2].end, phrases[3].start, phrases[6].end].map((n) => Math.round(n * 100) / 100), [0.3, 1.3, 1.7, 3.3]);
	// The comma was read without a pause, the full stop with one.
	const comma = spokenTimes("Two vegetables, both called kale. Which one would you grow for your kitchen?", 3.6, [{ start: 0.08, end: 1.87 }, { start: 2.3, end: 3.86 }]);
	assert.deepEqual([comma[4].text, comma[4].end, comma[5].text, comma[5].start], ["kale.", 1.87, "Which", 2.3]);
	assert.equal(spokenTimes("Hi", 4, parts).length, 1, "more pauses than words");
	const other = spokenTimes("One long line without any stop", 4, parts);
	assert.deepEqual([other[0].start, Math.round(other[5].end * 100) / 100], [0.3, 3.3]);
	assert.ok(other.every((w, i) => w.end > w.start && (i === 0 || w.start >= other[i - 1].end - 1e-9)));
	assert.ok(other.every((w) => !(w.start > 1.3 && w.start < 1.7)));
});

test("what a video says is read from its captions, unless something else in it has sound", () => {
	const subtitles = [{ words: [{ text: "Hi", startTime: 0, endTime: 1 }, { text: "there", startTime: 1, endTime: 5 }] }];
	const voice = { type: "audio", clips: [{ duration: 5 }] };
	const of = (tracks: object[]) => wordsInCaptions({ timeline: { subtitles, tracks }, mediaLibrary: { items: [{ id: "p", type: "image" }] } });
	assert.deepEqual(of([voice, { type: "video", clips: [{ mediaId: "p", volume: 1 }, { mediaId: "v", volume: 0 }] }])?.map((w) => w.text), ["Hi", "there"]);
	assert.equal(of([voice, { type: "video", clips: [{ mediaId: "v", volume: 1 }] }]), null, "footage that speaks");
	assert.equal(of([voice, voice]), null, "captions over half of the sound");
	assert.equal(of([]), null);
});

test("the template opens in the editor with each shot as long as its line, and captions that light up word by word", () => {
	const shots = [1, 2].map((n) => ({ ...shot(n), move: "camera" as const, image: { url: `https://f.example/${n}.png`, of: "" } }));
	const draft: IdeaDraft = { length: 15, ratio: "9:16", voice: "af_heart", captions: "default", shots: [{ ...shots[0], move: "ai", video: { url: "https://f.example/1.mp4", of: "", seconds: 5 } }, shots[1]], post: { title: "", caption: "", hashtags: [] } };
	const spoken = draft.shots.map((s, i) => ({ url: `https://f.example/${i}.wav`, seconds: 5.8 - i, words: spokenTimes(s.line, 5.8 - i) }));
	const edit = ideaEdit(draft, spoken) as { timeline: { tracks: Array<{ clips: Array<{ start: number; length: number; effect?: string; asset: Record<string, unknown> }> }> }; merge: Array<{ find: string; replace: string }> };
	const [captions, pictures, voice] = edit.timeline.tracks.map((t) => t.clips);
	assert.equal(captions.length, 1);
	assert.deepEqual(pictures.map((c) => [c.start, c.length, c.asset.type, c.effect]), [[0, 5.8 + GAP, "video", undefined], [6, 4.8 + GAP, "image", "kenBurnsOut"]]);
	assert.equal(pictures[0].asset.volume, 0);
	assert.ok(Number(pictures[0].asset.speed) >= SLOWEST && Number(pictures[0].asset.speed) < 1);
	assert.deepEqual(voice.map((c) => [c.start, c.length]), [[0, 5.8], [6, 4.8]]);
	assert.equal(edit.merge[0].find, captionMetaKey(0, 0));

	const project = shotstackToOpenReel(edit as never);
	const words = project.timeline.subtitles.flatMap((s) => s.words ?? []);
	assert.deepEqual(words.map((w) => w.text), draft.shots.flatMap((s) => s.line.split(" ")));
	assert.ok(words.every((w, i) => i === 0 || w.startTime >= words[i - 1].startTime));
	assert.ok(project.timeline.subtitles.every((s) => s.animationStyle === "karaoke"));
	assert.ok(Math.abs(project.timeline.duration - 11) < 0.3);

	assert.equal((ideaEdit({ ...draft, captions: "" }, spoken) as typeof edit).timeline.tracks.length, 2);
});
