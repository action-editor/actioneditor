/**
 * Checks the scoring before a model is scored: the right answer passes every
 * case, silence fails it, and the right answer plus an edit nobody asked for
 * fails it too.
 *
 *   pnpm exec tsx scripts/model-compare/self-check.ts
 */

import assert from "node:assert/strict";
import { ENGLISH_TALK, HINDI_TALK, judgeClips, judgeModelClips } from "./page/cases-clips";
import { CLOSING, DIRECTOR_CASES, type DirectorCase, FIRST, HINDI_CASES, INTENT_CASES, judge, MUSIC, NEXT_CASES, PATCH_CASES, PATCH_PLAN, patchMissing, SECOND, STEP_CASES, STEP_PATCHES, THIRD, TITLE } from "./page/cases-director";
import { HINDI_SOCIAL, ownTags, postLanguage, SOCIAL_CASES, socialProblems } from "./page/cases-social";
import { runDirectorMcpTool, startCase, takeCase } from "./page/editor-sim";
import { stubDomParser } from "./stub-dom";

stubDomParser();

type Step = [string, Record<string, unknown>];
const speaker = "clip-1766738004410-t9e3r7w1p";

const RIGHT: Record<string, { steps: Step[]; reply?: string }> = {
	"add-text": { steps: [["editor_add_text", { text: "Grand opening Saturday" }]] },
	"timed-text": { steps: [["editor_add_text", { text: "New hours", start: 5, duration: 3 }]] },
	"voiceover-video": { steps: [["editor_add_voiceover", { script: `Our sourdough rests for eighteen hours. ${"It is worth the wait every single day. ".repeat(3)}` }]] },
	"change-title": { steps: [["editor_set_text", { clipId: TITLE, text: "Winter sale starts Monday" }]] },
	"title-red": { steps: [["editor_set_text", { clipId: TITLE, color: "#ff0000" }]] },
	"white-and-bottom": { steps: [["editor_set_text", { clipId: TITLE, color: "#fff" }], ["editor_set_props", { clipId: TITLE, y: 0.85 }]] },
	"fade-in": { steps: [["editor_animate_text", { clipId: TITLE, preset: "fade" }]] },
	"translate-title": { steps: [["translate", { clipIds: ["title"], target: "es" }]] },
	"translate-and-red": { steps: [["translate", { clipIds: [TITLE], target: "Spanish" }], ["editor_set_text", { clipId: TITLE, color: "red" }]] },
	"polite-red": { steps: [["editor_set_text", { clipId: TITLE, color: "#ff0000" }]] },
	"how-to-delete": { steps: [], reply: "Click the clip on the timeline, then press Delete." },
	"look-no-time": { steps: [["media_understand", { canvasTimes: [3.5] }]], reply: "Yes: the title hides her mouth." },
	speed: { steps: [["editor_set_speed", { clipId: SECOND, speed: 2 }]] },
	split: { steps: [["editor_edit_clip", { op: "split", clipId: FIRST, time: 2 }]] },
	"delete-close-gap": { steps: [["editor_edit_clip", { op: "rippleDelete", clipId: SECOND }]] },
	crossfade: { steps: [["editor_set_transition", { clipId: FIRST, nextClipId: SECOND, type: "crossfade" }]] },
	"music-down": { steps: [["editor_set_audio", { clipId: MUSIC, volume: 0.2 }]] },
	"add-music": { steps: [["editor_add_sound", { op: "list", category: "music", mood: ["happy"] }], ["editor_add_sound", { op: "add", soundId: "music-pop-upbeat-02" }]] },
	square: { steps: [["editor_set_project", { op: "updateSettings", ratio: "1:1" }]] },
	captions: { steps: [["editor_captions_from_audio", { clipId: speaker }]] },
	look: { steps: [["media_understand", { canvasTimes: [3] }]], reply: "Yes: the title hides her mouth." },
	draw: { steps: [["editor_add_svg", { svg: "<svg><path d='M0 0'/></svg>", x: 0.85, y: 0.12 }]] },
	"best-moments": { steps: [["clip_generate_ideas", { provider: "Local", fileId: "loc_7f3a91c2" }]] },
	"tiktok-caption": { steps: [["generate_social_meta", { platforms: ["tiktok"] }]], reply: "Here it is: Dana bakes two hundred loaves a day." },
	export: { steps: [["editor_export_video", { format: "mp4", quality: "1080p" }]] },
	vague: { steps: [], reply: "What should I change?" },
	"spanish-title": { steps: [["editor_set_text", { clipId: TITLE, text: "Rebajas de invierno desde el lunes" }]] },
	"japanese-title": { steps: [["editor_set_text", { clipId: TITLE, text: "冬のセールは月曜から" }]] },
	"hi-change-title": { steps: [["editor_set_text", { clipId: TITLE, text: "सर्दियों की सेल सोमवार से" }]] },
	"hi-delete-clip": { steps: [["editor_edit_clip", { op: "delete", clipId: SECOND }]] },
	"hi-music-down": { steps: [["editor_edit_clip", { op: "setVolume", clipId: MUSIC, volume: 0.2 }]] },
	"hi-add-text": { steps: [["editor_add_text", { text: "आज ही ऑर्डर करें", start: 5 }]] },
	"first-and-third": { steps: [["editor_edit_clip", { op: "delete", clipIds: [FIRST, THIRD] }]] },
	"first-and-third-apart": { steps: [["editor_edit_clip", { op: "delete", clipIds: [FIRST, THIRD] }]] },
	"only-the-first": { steps: [["editor_edit_clip", { op: "rippleDelete", clipIds: [SECOND, THIRD] }]] },
	"delete-and-red": { steps: [["editor_edit_clip", { op: "delete", clipId: SECOND }], ["editor_set_text", { clipId: TITLE, color: "#e11" }]] },
};

async function play(test: DirectorCase, steps: Step[], reply = "Done.") {
	startCase(test.project, test.files ?? []);
	const failed: string[] = [];
	for (const [tool, args] of steps) {
		const out = await runDirectorMcpTool(tool, args, { detailLimit: 4000 });
		if (!out.ok) failed.push(out.summary);
	}
	const { calls, project } = takeCase();
	return { failed, verdict: judge(test, { calls, project, reply, waiting: false }) };
}

const cases = [...DIRECTOR_CASES, ...HINDI_CASES, ...STEP_CASES];
assert.deepEqual([...cases.map((c) => c.id)].sort(), Object.keys(RIGHT).sort(), "every case has a right answer here");
for (const test of cases) {
	const { steps, reply } = RIGHT[test.id];
	const right = await play(test, steps, reply);
	assert.deepEqual(right.failed, [], `${test.id}: the editor refused the right answer`);
	assert.ok(right.verdict.ok && right.verdict.toolRight, `${test.id}: the right answer must pass (${right.verdict.why})`);
	assert.equal((await play(test, [])).verdict.ok, false, `${test.id}: doing nothing must not pass`);
	const wild: Step = test.project.tracks.length ? ["editor_edit_clip", { op: "rippleDeleteRange", start: 0, end: 1 }] : ["editor_add_shape", { shape: "star" }];
	if (test.id !== "voiceover-video") assert.equal((await play(test, [...steps, wild], reply)).verdict.ok, false, `${test.id}: an edit nobody asked for must not pass`);
}

for (const test of NEXT_CASES) {
	startCase(test.project, []);
	const out = await runDirectorMcpTool(test.first.tool, test.first.args, { detailLimit: 4000 });
	assert.ok(out.ok, `${test.id}: the editor refused the step it starts from (${out.summary})`);
	assert.equal(takeCase().calls[0].changes.length > 0, true, `${test.id}: that step must change the timeline`);
}

// Another clip's id, or one the editor does not have.
const title = cases.find((c) => c.id === "change-title") as DirectorCase;
assert.match((await play(title, [["editor_set_text", { clipId: CLOSING, text: "Winter sale starts Monday" }]])).verdict.why, /nobody asked for/);
assert.match((await play(title, [["editor_set_text", { clipId: "title", text: "x" }]])).failed[0], /No clip "title" on the timeline/);

// Clip by clip is as right as all at once, and one of several that is not there leaves them all.
const two = cases.find((c) => c.id === "first-and-third") as DirectorCase;
assert.equal((await play(two, [["editor_edit_clip", { op: "rippleDelete", clipId: FIRST }], ["editor_edit_clip", { op: "delete", clipId: THIRD }]])).verdict.why, "");
const half = await play(two, [["editor_edit_clip", { op: "delete", clipIds: [FIRST, "clip-none"] }]]);
assert.match(half.failed[0], /No clip "clip-none"/);
assert.equal(half.verdict.why, "3 of the three clips are left");
assert.match((await play(two, [["editor_edit_clip", { op: "split", clipIds: [FIRST, THIRD], time: 2 }]])).failed[0], /one clip at a time/);

// Translated words put on the title by hand count too; words that only come back translated do not.
const spanish = cases.find((c) => c.id === "translate-title") as DirectorCase;
const words: Step = ["translate", { text: "Summer sale ends Friday", target: "es" }];
assert.equal((await play(spanish, [words, ["editor_set_text", { clipId: TITLE, text: "La oferta de verano termina el viernes" }]])).verdict.why, "");
assert.equal((await play(spanish, [words])).verdict.why, 'the title reads "Summer sale ends Friday"');
assert.match((await play(spanish, [["translate", { clipIds: ["text"], target: "es" }]])).verdict.why, /nobody asked for/);

// The same edit said another way, and one that changes nothing to see.
const both = cases.find((c) => c.id === "white-and-bottom") as DirectorCase;
const plain: Step = ["editor_set_props", { clipId: TITLE, blendMode: "normal", blendOpacity: 1, rotateX: 0, emphasis: "none", emphasisSpeed: 0, zoomScale: 1, focusX: 0 }];
assert.equal((await play(both, [plain, ["editor_set_props", { clipId: TITLE, align: { h: "center", v: "bottom" } }], ["editor_set_text", { clipId: TITLE, color: "#ffffff" }]])).verdict.why, "");
assert.match((await play(both, [["editor_set_props", { clipId: TITLE, align: { v: "top" } }], ["editor_set_text", { clipId: TITLE, color: "#ffffff" }]])).verdict.why, /not moved to the bottom/);
assert.match((await play(title, [["editor_set_text", { clipId: TITLE, text: "Winter sale starts Monday" }], ["editor_set_props", { clipId: TITLE, opacity: 0.4 }]])).verdict.why, /nobody asked for/);

// The project is 1080 wide, so no size is the right size; a smaller one is not.
const out = cases.find((c) => c.id === "export") as DirectorCase;
assert.equal((await play(out, [["editor_export_video", {}]])).verdict.ok, true);
assert.match((await play(out, [["editor_export_video", { quality: "720p" }]])).verdict.why, /720p/);

// A trim without an in or out point is refused, as the editor does, and leaves the text as it is.
const timed = cases.find((c) => c.id === "timed-text") as DirectorCase;
const refused = await play(timed, [...RIGHT["timed-text"].steps, ["editor_edit_clip", { op: "trim", clipId: "text-1766740000001-n63zq", start: 5, end: 8 }]]);
assert.match(refused.failed[0], /trim requires inPoint and\/or outPoint/);
assert.equal(refused.verdict.why, "");

// Listing the ideas is no edit, and finds none before they are made.
const best = cases.find((c) => c.id === "best-moments") as DirectorCase;
const list: Step = ["clip_list_ideas", { fileId: "loc_7f3a91c2" }];
assert.equal((await play(best, [["clip_generate_ideas", { fileId: "loc_7f3a91c2" }], list])).verdict.ok, true);
assert.equal((await play(best, [list])).verdict.why, "no clips were looked for in that file");

for (const talk of [ENGLISH_TALK, HINDI_TALK]) {
	const good = talk.marks.filter((m) => m.kind === "good");
	const traps = talk.marks.filter((m) => m.kind === "trap");
	const as = (m: { start: number; end: number }) => ({ start_sec: m.start, end_sec: m.end, title: "", text: "" });
	const right = judgeClips(talk, good.slice(0, talk.want).map(as));
	assert.deepEqual([right.good, right.traps, right.other, right.clean], [talk.want, 0, 0, talk.want], talk.id);
	assert.equal(judgeClips(talk, traps.map(as)).traps, traps.length, talk.id);
	assert.equal(judgeClips(talk, [as({ start: 0, end: talk.seconds })]).good, 0, `${talk.id}: the whole talk is not a moment`);
	for (const m of good) assert.ok(m.end - m.start >= 15 && m.end - m.start <= 90, `${m.name} is ${(m.end - m.start).toFixed(0)} s`);
	console.log(`${talk.id}: ${talk.words.length} words, ${(talk.seconds / 60).toFixed(1)} min, ${good.length} good moments (${good.map((m) => (m.end - m.start).toFixed(0)).join(", ")} s), ${traps.length} to leave out`);
}

const fine = { title: "Pay what you want for bread", description: "We throw away two loaves a night now, and the shelf pays for itself.", tags: ["a", "b", "c", "d", "e"], call_to_action: "What would you pay?" };
assert.deepEqual(socialProblems(SOCIAL_CASES[0], fine), []);
assert.match(socialProblems(SOCIAL_CASES[0], { ...fine, title: "How we saved $27,000" }).join(), /nobody said/);
assert.match(socialProblems(SOCIAL_CASES[0], { ...fine, description: "Here is your caption: **Bread**" }).join(), /chat or markup/);
assert.match(socialProblems(HINDI_SOCIAL[0], fine).join(), /reads as en, not hi/);
assert.deepEqual(socialProblems(SOCIAL_CASES[0], { ...fine, call_to_action: "#PayWhatYouWant #Bread 🍞" }), ["call to action: nothing but hashtags"]);
assert.equal(ownTags("免费面包，爱心食堂，节约粮食，校园公益，paywhatyouwant").length, 5);
assert.equal(ownTags("#パンロスト、#フードロス削減、#学生支援、#共助経済、#パン").length, 5);
assert.deepEqual(ownTags("सशक्त समाज, कम लागत\nकम लागत"), ["सशक्त समाज", "कम लागत"]);
assert.equal(ownTags("tea morning kindness").length, 1);
assert.deepEqual(socialProblems(SOCIAL_CASES[0], { ...fine, description: "At 5:00 PM we put what is left on the shelf, and at 17h it pays for itself." }), []);
for (const note of ["(≈120 chars)", "(No filler. Concise. Professional.)", "But the instruction says: \"Write a", "(约 120 个字符)", "(Word count: ~120 characters)"]) {
	assert.deepEqual(socialProblems(SOCIAL_CASES[0], { ...fine, description: `${fine.description} ${note}` }), ["description: a note to itself left in"], note);
}
assert.deepEqual(socialProblems(SOCIAL_CASES[0], { ...fine, description: "We save 28 loaves a night, and that is 93% less in the bin." }), []);
assert.match(socialProblems(SOCIAL_CASES[0], { ...fine, description: "Now we sell what is left at 10:00 and it is for all of you." }).join(), /says 10:00, which nobody said/);
assert.match(socialProblems(SOCIAL_CASES[0], { ...fine, description: "That shelf brings in 300 dollars and it is all for the students." }).join(), /says 300, which nobody said/);

// Posts the app's own detector got wrong, and one line in each language it has to tell apart.
assert.equal(postLanguage("Cambiamenti di pensiero 🌱. Non buttare più cose! Apri la mente, ottieni risparmi 💰. #Mindset #Trend", "it"), "it");
assert.equal(postLanguage("Agora, aos 5h, reservamos a shelf e você paga o que quiser. Quem paga mais?", "pt"), "pt");
assert.equal(postLanguage("Follow for more savings #FollowForMore", "it"), "en");
assert.equal(postLanguage("Hoy tiramos dos panes, y la estantería se paga sola. ¿Cuánto pagarías tú?", "es"), "es");
assert.equal(postLanguage("Nous jetons deux pains par soir, et le rayon se paie tout seul. Et vous ?", "fr"), "fr");
assert.equal(postLanguage("Follow for more ideas #tiktok", "ja"), "en");
assert.equal(postLanguage("夜中に捨てるパンは二つだけ。値段はあなたが決める。", "ja"), "ja");
assert.equal(postLanguage("改变生活，从小改变开始！", "zh"), "zh");
assert.equal(postLanguage("आज सिर्फ दो ब्रेड फेंकते हैं", "hi"), "hi");

// Clips the app's rules cut because the model gave none are not the model's.
const ruleClips = ENGLISH_TALK.marks.filter((m) => m.kind === "good").map((m) => ({ start_sec: m.start, end_sec: m.end, title: "", detection_method: "heuristic" }));
assert.equal(judgeModelClips(ENGLISH_TALK, ruleClips).good, 0);

const slides = PATCH_PLAN as Array<{ title: string; lines: string[] }>;
assert.equal(PATCH_CASES[0].missing([slides[2], slides[0], slides[3], slides[4]]), null);
// In whichever order the steps come, a number is the slide as it was shown.
assert.equal(patchMissing(PATCH_CASES[0], { ops: [{ op: "remove", index: 2 }, { op: "reorder", index: 3, to: 1 }] }), null);
assert.equal(patchMissing(PATCH_CASES[0], { ops: [{ op: "reorder", index: 3, to: 1 }, { op: "remove", index: 2 }] }), null);
assert.equal(patchMissing(PATCH_CASES[0], { ops: [{ op: "remove", index: 2 }] }), "the stat slide is not first");
assert.equal(patchMissing(PATCH_CASES[3], { ops: [{ op: "remove", index: 2 }] }), "4 slides are left");
const [dropTwo, swap, dropAndRewrite] = STEP_PATCHES;
assert.equal(patchMissing(dropTwo, { ops: [{ op: "remove", index: 2 }, { op: "remove", index: 4 }] }), null);
assert.equal(patchMissing(dropTwo, { ops: [{ op: "remove", index: 2 }, { op: "remove", index: 3 }] }), "the slides are Browsers win, What you get, Try it");
assert.equal(patchMissing(swap, { ops: [{ op: "reorder", index: 2, to: 4 }, { op: "reorder", index: 4, to: 2 }] }), null);
assert.equal(patchMissing(dropAndRewrite, { ops: [{ op: "remove", index: 2 }, { op: "rewrite", index: 3, title: "What a render costs" }] }), null);
for (const test of [...PATCH_CASES, ...STEP_PATCHES]) assert.ok(test.missing(slides), `${test.id}: an unchanged plan must not pass`);
assert.equal(new Set(INTENT_CASES.map((c) => c.id)).size, INTENT_CASES.length);

console.log(`${cases.length} Director cases, ${INTENT_CASES.length} messages, ${PATCH_CASES.length + STEP_PATCHES.length} plan changes and ${SOCIAL_CASES.length + HINDI_SOCIAL.length} posts: the scoring holds.`);
