/**
 * A video of a plan's idea: the script Claude writes and people change, whose key pays for it, and the
 * template it becomes, with captions, pictures and voice on tracks of their own.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { GET, PATCH, POST } from "../app/api/plan/[planId]/scripts/route";
import { aboutSeconds, clipLasts, cutOf, draftOf, hasImage, hasVideo, drawnIn, type IdeaDraft, imageOf, keptPart, MAX_CAPTION, needsNote, notedCaption, type Own, pictureOf, readDraft, SLOWEST, soundIn, spokenTimes, tagsIn, videoOf, workLeft } from "../lib/business/idea-video";
import { wordsInCaptions } from "@/lib/pipeline/agent/karaoke";
import { type IdeaToWrite, scriptPrompt, scriptsIn } from "../lib/business/idea-video-ask";
import { GAP, ideaEdit } from "../lib/business/idea-video-edit";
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
/** Whether Claude answers a question with an error. */
let failing: (prompt: string) => boolean;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	asked = [];
	reply = { videos: [script(1)] };
	failing = () => false;
	restore = useSite(
		() => db,
		async (request) => {
			if (request.url.includes("/v1/models")) return Response.json({ data: [{ id: "claude-opus-9", type: "model" }] });
			const body = (await request.json()) as Record<string, unknown>;
			asked.push({ key: request.headers.get("x-api-key") ?? "", body });
			const prompt = JSON.stringify(body);
			if (failing(prompt)) return Response.json({ error: { message: "down" } }, { status: 500 });
			return Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(typeof reply === "function" ? reply(prompt) : reply) }], usage: { input_tokens: 1, output_tokens: 1 } });
		},
	);
	// Sealing needs the site's settings, which are there from here on.
	const taken = { accountId: "a", platform: "tiktok", account: "Grower", url: "https://www.tiktok.com/@grower/video/1", text: "", postedAt: null, views: 900, likes: null, comments: null, shares: null, times: 3, sourceUrl: "", built: { opening: "Starts with the question", story: "Two pots, one tasted", ask: "" } };
	const report = { summary: "Film the garden.", audience: "home growers", reviews: [], ideas: [{ opening: OPENING, style: "Hold both up", format: "", platform: "tiktok", why: "They grow both", sourceUrl: taken.url }], rules: [], ownPosts: [], marketPosts: [taken], watch: [] };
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
	assert.match(JSON.stringify(asked[0].body.messages), /Taken from a video built so: Starts with the question.*in Spanish/);
	assert.deepEqual(free.drafts[OPENING].shots.map((s) => s.move), ["ai", "camera", "camera", "camera", "camera", "camera"]);
	assert.deepEqual(free.drafts[OPENING].post, { title: "Kale", caption: "Two kales.\n\nWhich one?", hashtags: ["kale", "gardenfood"] });
	// The plan was free, so its scripts are, also with a key of their own; a plan they made later is on that key.
	const [KEY_OF_THEIRS, [plan]] = ["sk-ant-own-0123456789abcdefghij", db.tables.plan_research];
	await saveOwnKey(db.client, MAKER, "anthropic", KEY_OF_THEIRS);
	const whose = async () => [(await scripts(MAKER, "POST", { opening: OPENING, locale: "en" })).body.key, asked.at(-1)?.key];
	assert.deepEqual(await whose(), ["free", "sk-ant-site-0123456789abcdefghij"]);
	plan.made_at = "2026-12-30T00:00:00Z";
	assert.deepEqual(await whose(), ["own", KEY_OF_THEIRS]);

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

test("ten scripts are asked for in two questions, and when one fails what the other wrote stays", async () => {
	db.tables.users.forEach((u) => Object.assign(u, u.id === MAKER ? { free_plan_at: "2026-12-29T00:00:00Z" } : {}));
	const { report } = db.tables.plan_research[0] as { report: { ideas: Array<{ opening: string }> } };
	report.ideas = Array.from({ length: 10 }, (_, i) => ({ ...report.ideas[0], opening: `Idea ${i}` }));
	const half = [1, 2, 3, 4, 5].map((n) => script(n));
	reply = (prompt: string) => (prompt.includes("Idea 7") ? { videos: [] } : { videos: half });
	const written = async () => Object.keys((await scripts(MAKER, "GET")).body.drafts).sort();
	await scripts(MAKER, "POST", { locale: "en" });
	assert.deepEqual([asked.length, await written()], [2, [0, 1, 2, 3, 4].map((i) => `Idea ${i}`)]);
	failing = (prompt) => prompt.includes("Idea 7");
	assert.equal((await scripts(MAKER, "POST", { locale: "en" })).status, 502);
	assert.equal((await written()).length, 5);
	failing = () => false;
	reply = { videos: half };
	assert.equal((await scripts(MAKER, "POST", { locale: "en" })).status, 200);
	assert.deepEqual([asked.length, (await written()).length], [4, 10], "only what was missing is asked for again");
});

test("a script is told what people ask where its idea answers that, and of the others nothing", () => {
	const about = { name: "Jane", website: "", report: null, length: 30 as const, language: "English" };
	const [asks, plain] = [{ opening: "Can kale live indoors?", style: "Hold it up", asked: "Does kale grow without a garden?" }, { opening: OPENING, style: "Hold both up" }];
	const [one, none] = [scriptPrompt([asks, plain], about), scriptPrompt([plain], about)];
	assert.ok(one.includes('Hold it up It answers what people ask: "Does kale grow without a garden?"') && one.includes("the lines answer that"));
	assert.ok(!none.includes("people ask"));
});

test("what is said and posted has no Markdown marks", () => {
	const marked = { ...script(1), title: "**Kale**", caption: "Two *kales*.\n\nWhich **one**?", shots: script(1).shots.map((s) => ({ ...s, line: `**${s.line}**` })) };
	const of = (video: unknown) => scriptsIn({ videos: [video] }, [{ opening: OPENING, style: "" }], 30).get(OPENING);
	assert.deepEqual(of(marked), of(script(1)));
});

test("the question holds only what the plan says, and asks for one line every five seconds", () => {
	const ideas: IdeaToWrite[] = [{ opening: OPENING, style: "Hold both up", why: "They grow both", platform: "tiktok" }];
	const words = scriptPrompt(ideas, { name: "garden", website: "", report: null, length: 60, language: "English" });
	assert.match(words, /exactly 12\./);
	assert.match(words, /1: "Two vegetables, both called kale"; Hold both up \(They grow both\) For tiktok\./);
	assert.ok(!words.includes("built"));
	const built = { opening: "Starts with the question", story: "Two pots, one tasted", ask: "" };
	const alike = scriptPrompt([{ ...ideas[0], built }], { name: "garden", website: "", report: null, length: 60, language: "English" });
	assert.match(alike, /For tiktok\. Taken from a video built so: Starts with the question \/ Two pots, one tasted\n/);
	assert.match(alike, /build this one the same way.*in words of your own\./);
});

test("a script is given what the plan found on a page, and marks a line about a real thing, which no drawn picture can show", async () => {
	const words = scriptPrompt([{ opening: OPENING, style: "Hold both up", facts: "Two pots at $4 each." }], { name: "garden", website: "", report: null, length: 30, language: "English" });
	assert.match(words, /Hold both up Facts it may state: Two pots at \$4 each\./);
	// An image model draws a product of theirs as it likes, so none is in a picture.
	assert.match(words, /A product the business designs or makes itself, .* is never drawn, nor anything a viewer would take for it/);
	assert.match(words, /real: true where .*shows its product worn or in use/);
	const report = (db.tables.plan_research[0] as { report: { ideas: Array<{ facts?: string }> } }).report;
	report.ideas[0].facts = "Two pots at $4 each.";
	await saveOwnKey(db.client, EDITOR, "anthropic", "sk-ant-own-0123456789abcdefghij");
	const marked = script(1);
	reply = { videos: [{ ...marked, shots: marked.shots.map((s, i) => ({ ...s, real: i === 1 })) }] };
	const got = (await scripts(EDITOR, "POST", { opening: OPENING, length: 30, locale: "en" })).body.drafts[OPENING];
	assert.ok(JSON.stringify(asked[0].body.messages).includes("Two pots at $4 each."));
	assert.deepEqual(got.shots.map((s) => s.real), [undefined, true, undefined, undefined, undefined, undefined]);
	assert.deepEqual(readDraft({ shots: [{ ...shot(1), real: "yes" }, { ...shot(2), real: true }] })?.shots.map((s) => s.real), [undefined, true]);
});

test("a post says that its pictures are AI-made, until every shot shows something of the person's own", () => {
	const own: Own = { kind: "photo", url: "https://x.test/home.jpg", name: "home", width: 9, height: 16, focus: 0.5 };
	const draft = (owned: number, caption: string) => readDraft({ shots: [1, 2].map((n) => ({ ...shot(n), ...(n <= owned ? { own } : {}) })), post: { title: "", caption, hashtags: [] } }) as IdeaDraft;
	const NOTE = "The pictures in this video are AI-made illustrations.";
	assert.deepEqual([0, 1, 2].map((n) => drawnIn(draft(n, "").shots)), ["all", "some", "none"]);
	assert.deepEqual([0, 1, 2].map((n) => notedCaption(draft(n, "Two kales."), NOTE)), [`Two kales.\n\n${NOTE}`, `Two kales.\n\n${NOTE}`, "Two kales."]);
	assert.equal(notedCaption(draft(0, ""), NOTE), NOTE);
	// A text that says so itself is left alone; one that only speaks of AI is not.
	for (const said of ["Pictures are AI-made illustrations.", "All shots: ai generated."]) assert.deepEqual([needsNote(draft(0, said)), notedCaption(draft(0, said), NOTE)], [false, said]);
	assert.ok(notedCaption(draft(0, "Our AI tool writes menus."), NOTE).endsWith(NOTE));
	const twice = notedCaption(draft(0, "画像です。\n\nAIで作成"), "AIで作成");
	assert.equal(twice, "画像です。\n\nAIで作成");
	// The longest text is cut, never the note.
	const long = notedCaption(draft(0, "a".repeat(MAX_CAPTION)), NOTE);
	assert.ok(long.length <= MAX_CAPTION && long.endsWith(`\n\n${NOTE}`));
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
	const [captions, above, below, voice] = edit.timeline.tracks.map((t) => t.clips);
	assert.equal(captions.length, 1);
	assert.deepEqual([...below, ...above].map((c) => [c.start, c.length, c.asset.type, c.effect]), [[0, 5.8 + GAP, "video", undefined], [5.5, 5.5, "image", "kenBurnsOut"]]);
	assert.equal(below[0].asset.volume, 0);
	assert.ok(Number(below[0].asset.speed) >= SLOWEST && Number(below[0].asset.speed) < 1);
	assert.deepEqual(voice.map((c) => [c.start, c.length]), [[0, 5.8], [6, 4.8]]);
	assert.equal(edit.merge[0].find, captionMetaKey(0, 0));

	const project = shotstackToOpenReel(edit as never);
	const words = project.timeline.subtitles.flatMap((s) => s.words ?? []);
	assert.deepEqual(words.map((w) => w.text), draft.shots.flatMap((s) => s.line.split(" ")));
	assert.ok(words.every((w, i) => i === 0 || w.startTime >= words[i - 1].startTime));
	assert.ok(project.timeline.subtitles.every((s) => s.animationStyle === "karaoke"));
	assert.ok(Math.abs(project.timeline.duration - 11) < 0.3);

	assert.equal((ideaEdit({ ...draft, captions: "" }, spoken) as typeof edit).timeline.tracks.length, 3);
});

test("each picture fades into the next with neither of them gone before the other is there; clips are cut, and so is a shot too short", () => {
	type Clip = { start: number; length: number; transition?: { in?: string; out?: string } };
	const still = (n: number) => ({ ...shot(n), move: "camera" as const, image: { url: `https://f.example/${n}.png`, of: "" } });
	const clip = (n: number) => ({ ...still(n), move: "ai" as const, video: { url: `https://f.example/${n}.mp4`, of: "", seconds: 9 } });
	const made = (shots: object[], seconds = 3.8) => {
		const draft = { ...(readDraft({ shots: [still(1)], captions: "" }) as IdeaDraft), shots } as IdeaDraft;
		return ideaEdit(draft, shots.map((_, i) => ({ url: `https://f.example/${i}.wav`, seconds, words: [] })));
	};
	const pictures = (edit: Record<string, unknown>) => {
		const [above, below] = (edit.timeline as { tracks: Array<{ clips: Clip[] }> }).tracks.map((t) => t.clips);
		return Array.from({ length: above.length + below.length }, (_, i) => (i % 2 ? above : below)[Math.floor(i / 2)]);
	};
	const stills = made([1, 2, 3, 4].map(still));
	const all = pictures(stills);
	// Half of each fade lies before the next line begins, half after it.
	assert.deepEqual(all.map((c) => [c.start, Math.round((c.start + c.length) * 100) / 100]), [[0, 4.25], [3.75, 8.25], [7.75, 12.25], [11.75, 16]]);
	assert.deepEqual(all.map((c) => c.transition), [undefined, { in: "fadeFast", out: "fadeFast" }, undefined, { in: "fadeFast" }], "the upper one fades, over one that is wholly there");
	const [upper] = shotstackToOpenReel(stills as never).timeline.tracks.map((t) => t.clips);
	const opacity = (upper[0].keyframes ?? []).filter((k) => k.property === "opacity").map((k) => [Math.round(k.time * 100) / 100, k.value]);
	assert.deepEqual(opacity, [[0, 0], [0.5, 1], [4, 1], [4.5, 0]]);
	// A clip is shown for as long as its line and no longer, so the fade beside one lies in its own time.
	const mixed = pictures(made([clip(1), still(2), clip(3), clip(4)]));
	assert.deepEqual(mixed.map((c) => [c.start, c.length, c.transition]), [[0, 4, undefined], [3.5, 5, { in: "fadeFast", out: "fadeFast" }], [8, 4, undefined], [12, 4, undefined]]);
	assert.ok(pictures(made([still(1), still(2)], 0.6)).every((c) => !c.transition), "no time to fade in and out");
});

const WIDE: Own = { kind: "clip", url: "https://files.example/garden.mp4", name: "garden.mp4", width: 1920, height: 1080, seconds: 20, from: 4, focus: 0.5 };
const PHOTO: Own = { kind: "photo", url: "https://files.example/kale.jpg", name: "kale.jpg", width: 3000, height: 2000, focus: 0 };

test("a person's own photo or clip is shown in place of a drawn picture, takes no GPU time, and the drawn one is kept", () => {
	const drawn = { ...shot(1), move: "camera" as const };
	const base = readDraft({ shots: [{ ...drawn, own: WIDE }, { ...drawn, own: PHOTO }, drawn], length: 15 }) as IdeaDraft;
	assert.deepEqual([base.shots[0].own, base.shots[1].own, base.shots[2].own], [WIDE, PHOTO, undefined]);
	assert.deepEqual([workLeft(base).images, workLeft(base).videos], [1, 0], "only the third is drawn");
	assert.equal(hasImage(base.shots[1], "9:16"), false, "the photo is still to be cropped");

	const photo = { ...base.shots[1], image: { url: "https://x.example/ai.png", of: imageOf(drawn, "9:16") }, own: { ...PHOTO, cut: { url: "https://x.example/cut.jpg", of: cutOf(PHOTO, "9:16") } } };
	assert.deepEqual([hasImage(photo, "9:16"), hasImage(photo, "1:1"), pictureOf(photo)?.url], [true, false, "https://x.example/cut.jpg"]);
	assert.equal(hasImage({ ...photo, own: { ...photo.own, focus: 1 } }, "9:16"), false, "another part is another picture");
	assert.equal(hasImage({ ...photo, own: undefined }, "9:16"), true, "the drawn one is there again");
	assert.equal(workLeft({ ...base, shots: [{ ...photo, move: "ai" }] }).videos, 1, "a photo can be made to move");
	assert.equal(videoOf(photo).startsWith("https://x.example/cut.jpg"), true);

	for (const bad of [{ ...WIDE, url: "javascript:alert(1)" }, { ...WIDE, kind: "page" }, { ...WIDE, width: 0 }, { ...WIDE, seconds: undefined }]) assert.equal(readDraft({ shots: [{ ...drawn, own: bad }] })?.shots[0].own, undefined);
	const odd = readDraft({ shots: [{ ...drawn, own: { ...WIDE, focus: 7, from: 99 } }] })?.shots[0].own;
	assert.deepEqual([odd?.focus, odd?.from], [0.5, 0]);
});

test("the part of a file that shows fills the video, and a clip too short for its line is known", () => {
	const part = keptPart(PHOTO, "9:16");
	assert.deepEqual([part.x, part.y, part.height], [0, 0, 1]);
	assert.ok(Math.abs((part.width * 3000) / 2000 - 9 / 16) < 1e-9);
	const low = keptPart({ width: 1080, height: 1920, focus: 1 }, "1:1");
	assert.ok(Math.abs(low.y + low.height - 1) < 1e-9 && low.x === 0);
	assert.deepEqual([clipLasts(WIDE, 16), clipLasts({ ...WIDE, from: 10 }, 16), clipLasts({ ...WIDE, from: 10 }, 10 / SLOWEST)], [true, false, true]);
	assert.ok(Math.abs(aboutSeconds("one two three four five six seven eight nine ten eleven twelve thirteen") - 5) < 0.01);
	assert.ok(aboutSeconds("同じケールという名前の野菜が二つあります") > 2);
});

test("the person's clip plays silently from where it starts, moved so its chosen part shows; a photo is shown as it was cropped", () => {
	const cut = { url: "https://x.example/cut.jpg", of: "" };
	const draft = readDraft({ captions: "", shots: [{ ...shot(1), own: { ...WIDE, focus: 0 } }, { ...shot(2), own: { ...WIDE, from: 17 } }, { ...shot(3), own: { ...PHOTO, cut } }] }) as IdeaDraft;
	const said = { url: "https://x.example/v.wav", seconds: 3.8, words: [] };
	const { tracks } = ideaEdit(draft, [said, said, said]).timeline as { tracks: Array<{ clips: Array<{ asset: Record<string, unknown>; offset?: { x: number; y: number }; effect?: string }> }> };
	const [[second], [first, third]] = tracks.map((t) => t.clips);
	assert.deepEqual(first.asset, { type: "video", src: WIDE.url, volume: 0, fit: "cover", trim: 4 });
	// 16:9 over 9:16 is 3.16 times as wide as the canvas: its left edge shows when it is moved right by half of what is over.
	assert.deepEqual(first.offset, { x: 1.08, y: 0 });
	assert.deepEqual([second.offset, second.asset.speed, second.effect], [undefined, 0.75, undefined]);
	assert.deepEqual([third.asset, third.offset, third.effect], [{ type: "image", src: cut.url, fit: "cover" }, undefined, "kenBurnsIn"]);
});
