/**
 * "What is in this video?" asked of the Director goes to the vision model,
 * not to the pipeline wizard or the page-to-video flow.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { backgroundJobNote, lookNoteBody, readJobPoll } from "../lib/ai-director/background-jobs";
import { detectLookRequest, lookArgs, lookReply } from "../lib/ai-director/look";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const MP4 = "https://cdn.example/storage/v1/object/public/post-media/a%20b/phase3-tab-test.mp4";

test("a describe with a video link is a describe of that video", () => {
	const look = detectLookRequest(`Describe what is in this video: ${MP4}`);
	assert.deepEqual(look, { mode: "describe", videoUrl: MP4 });
});

test("a question about the video keeps the question, without the link", () => {
	const look = detectLookRequest(`What is the person wearing in this video? ${MP4}`);
	assert.equal(look?.mode, "ask");
	assert.equal(look?.videoUrl, MP4);
	assert.equal(look?.question, "What is the person wearing in this video?");
});

test("two picture links and 'same' is a compare", () => {
	const look = detectLookRequest("Are these the same product? https://x.test/a.jpg https://x.test/b.png");
	assert.deepEqual(look, { mode: "compare", images: ["https://x.test/a.jpg", "https://x.test/b.png"] });
});

test("a picked file on This computer is looked at by id; a picked cloud file by url", () => {
	const local = detectLookRequest("What's in this video?", [{ fileId: "f1", provider: "Local", name: "clip.mp4" }]);
	assert.deepEqual(local, { mode: "describe", fileId: "f1", provider: "Local" });
	const cloud = detectLookRequest("Describe this picture", [{ fileId: "f2", provider: "SharedStorage", name: "still.png", url: "https://x.test/still.png" }]);
	// The account's file rides along, so what the model saw is kept as searchable moments.
	assert.deepEqual(cloud, { mode: "describe", images: ["https://x.test/still.png"], file: { provider: "SharedStorage", fileId: "f2" } });
});

test("media_understand gets the picked account file as `file`; a file on This computer never leaves the browser", () => {
	const box = detectLookRequest("What is the person holding in this video?", [
		{ fileId: "b1", provider: "HighLevel", sourceId: "conn-1", name: "talk.mp4", url: "https://x.test/talk.mp4" },
	]);
	assert.ok(box);
	assert.deepEqual(lookArgs(box), {
		mode: "ask",
		question: "What is the person holding in this video?",
		videoUrl: "https://x.test/talk.mp4",
		file: { provider: "HighLevel", fileId: "b1", sourceId: "conn-1" },
	});
	const local = detectLookRequest("Describe this video", [{ fileId: "f1", provider: "Local", name: "clip.mp4", url: "blob:x" }]);
	assert.ok(local);
	assert.equal(local.file, undefined);
	assert.equal(lookArgs(local).file, undefined);
	// Even a hand-made request naming a Local file sends no `file`.
	assert.equal(lookArgs({ mode: "describe", fileId: "f1", file: { provider: "Local", fileId: "f1" } }).file, undefined);
	// A link in the message is not a picked file.
	assert.equal(lookArgs(detectLookRequest(`Describe what is in this video: ${MP4}`) ?? { mode: "describe" }).file, undefined);
});

test("on-screen text, named things, and a scene timeline are looks in their own modes", () => {
	const PNG = "https://x.test/shot.png";
	assert.deepEqual(detectLookRequest(`Read the text that is on screen in this picture: ${PNG}`), { mode: "ocr", images: [PNG] });
	assert.deepEqual(detectLookRequest(`What does the sign say in this photo? ${PNG}`), { mode: "ocr", images: [PNG] });
	assert.deepEqual(detectLookRequest(`What objects are in this picture? ${PNG}`), { mode: "objects", images: [PNG] });
	assert.deepEqual(detectLookRequest(`List the products and logos in this video ${MP4}`), { mode: "objects", videoUrl: MP4 });
	assert.deepEqual(detectLookRequest(`Make a scene timeline of this video with the cuts between 0 and 12 seconds: ${MP4}`), {
		mode: "describe",
		clipTimeline: true,
		windows: [{ fromSec: 0, toSec: 12 }],
		videoUrl: MP4,
	});
	assert.deepEqual(detectLookRequest(`Where are the scene cuts in this clip from 5s to 20s and from 30 to 40 seconds? ${MP4}`), {
		mode: "describe",
		clipTimeline: true,
		windows: [
			{ fromSec: 5, toSec: 20 },
			{ fromSec: 30, toSec: 40 },
		],
		videoUrl: MP4,
	});
	assert.deepEqual(detectLookRequest(`Scene timeline for this video ${MP4}`), { mode: "describe", clipTimeline: true, videoUrl: MP4 });
	// A timeline needs a video: over a picture the words are a plain describe.
	assert.deepEqual(detectLookRequest(`Give me the scene timeline of this picture ${PNG}`), { mode: "describe", images: [PNG] });
	// A picked file on This computer.
	const local = detectLookRequest("Find the scene cuts in this video", [{ fileId: "f1", provider: "Local", name: "clip.mp4" }]);
	assert.deepEqual(local, { mode: "describe", clipTimeline: true, fileId: "f1", provider: "Local" });
	// Still not a look.
	assert.equal(detectLookRequest("Read the docs on how to add captions"), null);
	assert.equal(detectLookRequest("Add the text 'hello' to this clip"), null);
});

test("the OCR, objects, and timeline replies read their own shapes", () => {
	assert.equal(lookReply({ ok: true, mode: "ocr", structured: { text: "60 Second Sign Up" } }), 'Text on screen: "60 Second Sign Up".');
	assert.equal(lookReply({ ok: true, mode: "ocr", structured: { text: "" } }), "No text on screen.");
	assert.equal(
		lookReply({ ok: true, mode: "objects", structured: { people: ["a man"], products: [], logos: ["Acme"], furniture: [], other: [] }, where: "browser" }),
		"People: a man. Logos: Acme. in your browser.",
	);
	assert.equal(
		lookReply({
			ok: true,
			durationSec: 16.2,
			frames: [
				{ t: 0, description: "A man at a desk." },
				{ t: 5, description: "A close-up of a microphone." },
			],
			sceneChanges: [{ t: 3.26, score: 0.8 }],
			where: "browser",
		}),
		"Scene timeline (16s long): 0s: A man at a desk. | 5s: A close-up of a microphone. Cuts at 3.3s. Read in your browser.",
	);
	assert.match(lookReply({ ok: true, frames: [{ t: 0, description: "x" }], sceneChanges: [] }), /No cuts in the scanned windows\.$/);
});

test("making, a page link, a plain question, and a job note are not looks", () => {
	assert.equal(detectLookRequest("Make a video about our pricing"), null);
	assert.equal(detectLookRequest("Make a slideshow from https://example.com/blog/post"), null);
	assert.equal(detectLookRequest("What is in this video?"), null, "nothing to look at");
	assert.equal(detectLookRequest("How do I add captions?"), null);
	assert.equal(detectLookRequest(`BACKGROUND JOB done tool=media_understand jobId=j ${MP4}`), null);
	assert.equal(detectLookRequest("Turn this picture into a video https://x.test/a.jpg"), null);
});

test("the reply reads the structured answer, the frames, and where it ran", () => {
	const describe = lookReply({
		ok: true,
		mode: "describe",
		where: "browser",
		structured: { caption: "A man talks in an office.", setting: "Office.", action: "Talking.", mood: "Calm.", camera: "Wide.", minor: false },
		frames: [{ time: 0 }, { time: 12.05 }, { time: 24.04 }],
	});
	assert.equal(describe, "A man talks in an office. Setting: Office. Action: Talking. Mood: Calm. Camera: Wide. Looked at 3 frames (0s, 12s, 24s) in your browser.");
	assert.equal(lookReply({ ok: true, mode: "ask", structured: { answer: "A black t-shirt", evidence: "the shirt is black", minor: false }, frames: [{ time: 0 }] }), "A black t-shirt (the shirt is black) Looked at 1 frame (0s) on a vision box.");
	assert.equal(lookReply({ ok: true, mode: "ask", structured: { answer: "x", evidence: "y", minor: true } }).includes("x (y)"), true, "an older minor flag no longer hides the answer");
	assert.equal(lookReply({ ok: false, error: "vision model returned non-JSON" }), "I couldn't read the pictures: vision model returned non-JSON");
});

test("a box's finished job rides the note as the compact result and comes back as the look reply", () => {
	const poll = readJobPoll({ status: "done", result: { ok: true, mode: "describe", text: "{...}".repeat(300), structured: { caption: "A desk.", minor: false }, frames: [{ time: 1, imageUrl: "https://x/1.jpg" }] } });
	assert.equal(poll.kind, "ready");
	if (poll.kind !== "ready") return;
	const note = backgroundJobNote("media_understand", "job-9", poll);
	assert.match(note, /^BACKGROUND JOB done tool=media_understand jobId=job-9 \{/);
	assert.ok(!note.includes("{...}"), "the duplicate raw text stays out of the note");
	const body = JSON.parse(note.slice(note.indexOf("{"), note.lastIndexOf("}") + 1));
	assert.deepEqual(body, lookNoteBody(poll.result));
	assert.equal(lookReply(body), "A desk. Looked at 1 frame (1s) on a vision box.");
	const flow = read("lib/ai-director/storyboard-flow.ts");
	assert.match(flow, /if \(tool === "media_understand"\) \{\s*const body = jsonAfterPrefix\(note\);/);
});

test("the runtime looks before any flow, and the help chat's pipeline gates let a look through", () => {
	const runtime = read("lib/ai-director/director-runtime.ts");
	const lookAt = runtime.indexOf("detectLookRequest(request, opts.files)");
	const storyboardAt = runtime.indexOf("await runStoryboardTurn({");
	assert.ok(lookAt > 0 && lookAt < storyboardAt, "the look check runs before the storyboard flow");
	const hub = read("packages/actioneditor-editor/tour/TourHub.tsx");
	assert.match(hub, /const looking = helpMode === "do" && detectLookRequest\(text, pickedFilesRef\.current\) !== null;/);
	assert.match(hub, /const needsPipeline = helpMode === "do" && !looking && !noPipelines && !aboutTheOpenVideo\(text\);/);
	assert.match(hub, /!looking && !noPipelines && wantsTemplateGroups\(text\)/, "the group gate yields to a look");
	assert.equal((hub.match(/if \(needsPipeline && /g) ?? []).length, 2, "the pipeline-pick and wizard gates yield to a look, and to the open video");
	assert.match(read("package.json"), /tsx --test test\/director-look\.test\.ts/, "the unit chain runs this file");
});

test("'is this the same person' over two pictures goes to the face compare, not the picture model", async () => {
	const { faceCompareReply } = await import("../lib/ai-director/look");
	const a = "https://x.test/a.jpg";
	const b = "https://x.test/b.jpg";
	assert.deepEqual(detectLookRequest(`Are these two pictures of the same person? ${a} and ${b}`), { mode: "compare", face: true, images: [a, b] });
	assert.deepEqual(detectLookRequest(`Is it the same person in ${a} ${b}`), { mode: "compare", face: true, images: [a, b] });
	assert.deepEqual(detectLookRequest(`Are these the same product? ${a} ${b}`), { mode: "compare", images: [a, b] });
	assert.deepEqual(detectLookRequest(`Compare ${a} with ${b}: what changed?`), { mode: "compare", images: [a, b] });
	assert.equal(detectLookRequest(`Is this the same person? ${a}`)?.face, undefined, "one picture is a plain look");
	assert.equal(
		faceCompareReply({ ok: true, where: "browser", kept: [{ url: a, face: null, body: null, nsfw: false }], discarded: [{ url: b, reason: "similarity", face: 0.12, body: 0.8 }] }, [a, b]),
		"Same person: no. Picture 2 is a different person (face match 0.12). Compared in your browser.",
	);
	assert.equal(
		faceCompareReply({ ok: true, kept: [{ url: a, face: null, body: null, nsfw: false }, { url: b, face: 0.71, body: 0.9, nsfw: false }], discarded: [] }, [a, b]),
		"Same person: yes. Picture 2 is the same person as picture 1 (face match 0.71). Compared on a vision box.",
	);
	assert.equal(
		faceCompareReply({ ok: true, where: "browser", kept: [], discarded: [{ url: a, reason: "no-face", face: null, body: null }, { url: b, reason: "no-face", face: null, body: null }] }, [a, b]),
		"No face I could find in these pictures, so there is nothing to compare. Compared in your browser.",
	);
	assert.match(faceCompareReply({ ok: false, error: "no model" }), /^I couldn't compare the faces: no model$/);
	const look = read("lib/ai-director/look.ts");
	assert.match(look, /invokeDirectorServerTool\("editor_compare_media", \{ images: look\.images, requireFace: true \}\)/);
	assert.match(read("lib/ai-director/storyboard-flow.ts"), /if \(tool === "editor_compare_media"\) \{\s*const body = jsonAfterPrefix\(note\);\s*const reply = body \? faceCompareReply\(body\)/);
	assert.match(read("lib/ai-director/background-jobs.ts"), /tool === "editor_compare_media"/);
});

test("a timeline asked over windows gets caption times inside them, and a cuts-only answer still reads", async () => {
	const { windowCaptionTimes } = await import("../lib/ai-director/look");
	assert.deepEqual(windowCaptionTimes([{ fromSec: 0, toSec: 12 }]), [0, 3, 6, 9]);
	assert.deepEqual(windowCaptionTimes([{ fromSec: 5, toSec: 20 }, { fromSec: 0, toSec: 4 }]), [0, 1, 2, 3, 6, 9, 12, 15, 18]);
	assert.equal(
		lookReply({ ok: true, mode: "describe", where: "browser", durationSec: 24, frames: [], sceneChanges: [{ t: 3.25, score: 0.5 }] }),
		"Scene timeline (24s long): no still came out readable. Cuts at 3.3s. Read in your browser.",
	);
	assert.match(read("lib/ai-director/look.ts"), /windows: look\.windows, times: windowCaptionTimes\(look\.windows\)/);
});

test("'every 5 seconds' or 'at 3s and 12s' over a video samples it; a spacing or more than four moments becomes a timeline", async () => {
	const { detectSampling } = await import("../lib/ai-director/look");
	assert.deepEqual(detectSampling("describe this video every 5 seconds"), { everySec: 5 });
	assert.deepEqual(detectSampling("sample it once every second"), { everySec: 1 });
	assert.deepEqual(detectSampling("what is at 12s, 3 and 12 seconds"), { times: [3, 12] });
	assert.deepEqual(detectSampling("what is in this video"), {});
	const local = [{ fileId: "f1", provider: "Local", name: "clip.mp4", contentType: "video/mp4" }];
	assert.deepEqual(detectLookRequest("Describe this video every 5 seconds", local), {
		mode: "describe",
		clipTimeline: true,
		everySec: 5,
		fileId: "f1",
		provider: "Local",
	});
	const moments = detectLookRequest("What is the person holding in this video at 3s and 12s?", local);
	assert.equal(moments?.mode, "ask");
	assert.deepEqual(moments?.times, [3, 12]);
	assert.equal(moments?.clipTimeline, undefined, "four moments or fewer stay a plain look");
	const many = detectLookRequest(`Describe this video at 1, 2, 3, 4, 5 and 6 seconds ${MP4}`);
	assert.equal(many?.clipTimeline, true, "more than four moments is a timeline");
	assert.deepEqual(many?.times, [1, 2, 3, 4, 5, 6]);
	assert.equal(many?.videoUrl, MP4);
	const picture = detectLookRequest("Describe this picture every 5 seconds", [
		{ fileId: "p1", provider: "Local", name: "still.png", contentType: "image/png" },
	]);
	assert.deepEqual(picture, { mode: "describe", fileId: "p1", provider: "Local" }, "a picture is never sampled");
	const src = read("lib/ai-director/look.ts");
	assert.match(src, /\.\.\.\(look\.everySec !== undefined \? \{ everySec: look\.everySec \} : \{\}\)/);
	assert.match(src, /\.\.\.\(look\.times\?\.length \? \{ times: look\.times \} : \{\}\)/);
});
