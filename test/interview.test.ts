import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { schemaColumn, schemaHasTable } from "./helpers/schema-sql";
import { nvencFitFilter } from "../workers/ai-image-video/src/h264-encode.mjs";
import {
	backgroundStillNegative,
	backgroundStillPrompt,
	characterStillNegative,
	characterStillPrompt,
	INTERVIEW_CHUNK_TAIL_SEC,
	INTERVIEW_JCUT_SEC,
	INTERVIEW_OPENING_SEC_DEFAULT,
	INTERVIEW_PLATE_CANDIDATES_DEFAULT,
	INTERVIEW_REACTION_SEC,
	INTERVIEW_SPEECH_TAIL_SEC,
	INTERVIEW_UPSCALE,
	INTERVIEW_UPSCALE_MODEL,
	INTERVIEW_UPSCALE_PASS,
	interviewBeatSeconds,
	interviewCloseCrop,
	interviewCloseCropAtFace,
	interviewCueWindow,
	interviewJoinFilter,
	interviewJoinPlan,
	interviewLineJobArgs,
	interviewOpeningFilter,
	interviewZoomFilter,
	interviewOptions,
	interviewPlateScore,
	interviewPlateSeed,
	interviewRedoPlan,
	interviewCuts,
	interviewSrt,
	interviewPushAmount,
	interviewPushFilter,
	interviewReactionMotion,
	interviewShotPlan,
	interviewTwoShotStart,
	interviewVoiceFilter,
	splitInterviewLine,
	interviewMotion,
	interviewPlaceFallbackPrompt,
	interviewPlacePrompt,
	parseInterviewBeats,
	validateInterview,
	faceYaw,
	interviewCutaway,
	interviewCutawayFilter,
	interviewFaceTurned,
	interviewPlateJobArgs,
	interviewRerollSeed,
	interviewYawSampleTimes,
	isPortraitFrame,
	stillCacheText,
	INTERVIEW_CUTAWAY_SEC,
	INTERVIEW_YAW_LIMIT,
	interviewListenerLooksAway,
	interviewListenerScore,
	interviewMergeShortCues,
	isInterviewCutaway,
	INTERVIEW_CHUNK_MIN_WORDS,
	INTERVIEW_CUE_MIN_SEC,
	INTERVIEW_OVERLAY_REST_SEC,
	INTERVIEW_REACTION_DRAW_SEC,
	interviewReactionKeep,
	interviewRerollRecord,
	interviewListenerStillPrompt,
	INTERVIEW_SETTLE_SEC,
	INTERVIEW_FPS,
	interviewDrawSeconds,
	interviewSettleTrimArgs,
	interviewLastFrameArgs,
	interviewAddPart,
	interviewPartKey,
	interviewPartsFromResult,
	interviewSinglePrompt,
	interviewSingleMatches,
} from "../workers/gpu-panel/interview.mjs";
import { readSource } from "./helpers/read-source";

test("a short line stays near four seconds and a long line caps at eight", () => {
	assert.equal(interviewBeatSeconds("Hello there"), 4);
	assert.equal(interviewBeatSeconds("one two three four five six seven eight nine ten"), 5);
	assert.ok(interviewBeatSeconds("word ".repeat(40)) <= 8);
});

test("interview lines can return to the same person or start on a new background", () => {
	const beats = parseInterviewBeats([
		{ who: "left", text: "What brought you out today?" },
		{ who: "right", text: "The weather.", start: "previous" },
		{ who: "left", text: "And now?", start: "background", backgroundPrompt: "a rainy alley" },
		{ who: "left", text: "   " },
	]);
	assert.equal(beats.length, 3);
	assert.equal(beats[0].start, "plate");
	assert.equal(beats[1].who, "right");
	assert.equal(beats[1].start, "previous");
	assert.equal(parseInterviewBeats([{ who: "left", text: "Hi" }, { who: "right", text: "Hey" }])[1].start, "plate");
	assert.equal(parseInterviewBeats([{ who: "left", text: "Hi", shot: "close" }])[0].shot, "close");
	assert.equal(beats[2].who, "left");
	assert.equal(beats[2].start, "background");
	assert.match(characterStillPrompt("a pixar fox"), /pixar fox/);
	assert.match(characterStillPrompt("a pixar fox"), /waist up/);
	assert.doesNotMatch(characterStillPrompt("a pixar fox"), /full body/);
	assert.match(interviewMotion("left", ""), /stay standing/);
	assert.match(interviewMotion("left", ""), /listens with small nods/);
	assert.match(interviewMotion("right", "", "close"), /close-up.*person on the right/);
	assert.doesNotMatch(interviewMotion("right", "", "close"), /both people/);
	assert.match(interviewMotion("left", ""), /faces stay large/);
	assert.match(backgroundStillPrompt("a city sidewalk"), /deserted/);
	assert.match(backgroundStillPrompt("a city sidewalk"), /close to the camera/);
	assert.match(backgroundStillNegative(), /people/);
	assert.match(characterStillNegative(), /bench/);
	// A "no X" clause draws X: every prompt names what belongs in the picture.
	for (const text of [
		characterStillPrompt("a pixar fox"),
		backgroundStillPrompt("a city sidewalk"),
		interviewPlacePrompt(),
		interviewPlaceFallbackPrompt(),
		interviewMotion("left", ""),
	]) {
		assert.doesNotMatch(text, /\bno\b|\bnobody\b|\bdo not\b|\bnever\b|\bwithout\b/i, text);
	}
	assert.match(interviewPlacePrompt(), /cropped around the waist/);
	assert.match(interviewPlacePrompt(), /Picture 2 on the left/);
	assert.match(interviewPlacePrompt(), /Picture 3 on the right/);
	assert.match(interviewPlaceFallbackPrompt(), /first character on the left/);
	// "Every seat empty" turned an outdoor street into an indoor hall of seats: the
	// background is kept by naming what it is made of.
	for (const text of [interviewPlacePrompt(), interviewPlaceFallbackPrompt()]) {
		assert.doesNotMatch(text, /\bseats?\b/i, text);
		assert.match(text, /same buildings, ground, light and time of day/, text);
	}
	assert.match(interviewMotion("right", "a bus passes"), /person on the right/);
	assert.match(interviewMotion("right", "a bus passes"), /bus passes/);
});

test("each side needs a character, and Chatterbox needs a recording", () => {
	assert.throws(
		() =>
			validateInterview({
				left: { prompt: "a woman in a red jacket", engine: "kokoro" },
				right: { prompt: "a pixar dog", engine: "chatterbox" },
				background: { prompt: "a sidewalk" },
				beats: [{ who: "left", text: "Hi" }],
			}),
		/Chatterbox/,
	);
	const beats = validateInterview({
		left: { imagePath: "/tmp/left.png", engine: "kokoro", voice: "af_heart" },
		right: { prompt: "an owl", engine: "kokoro", voice: "am_adam" },
		background: { imagePath: "/tmp/street.png" },
		beats: [{ who: "right", text: "Hello", start: "previous" }],
	});
	assert.equal(beats[0].start, "plate");
	assert.equal(beats[0].who, "right");
});

test("the panel cutout and interview jobs use the existing runners", () => {
	const panel = readFileSync(new URL("../workers/gpu-panel/gpu-panel.mjs", import.meta.url), "utf8");
	assert.match(panel, /removeStillBackground/);
	assert.match(panel, /runInterview/);
	assert.match(panel, /runSceneJob/);
	const html = readFileSync(new URL("../workers/gpu-panel/gpu-panel.html", import.meta.url), "utf8");
	assert.match(html, /Original/);
	assert.match(html, /Output/);
	assert.match(html, /data-fill="2"/);
	assert.match(html, /data-fill="4"/);
	assert.match(html, /Street interview/i);
	const form = html.slice(html.indexOf("function renderInterview"), html.indexOf("function renderLipSync"));
	assert.match(form, /frameField\(true, "16:9"\)/);
	assert.match(form, /id="f-width"/);
	assert.match(form, /id="f-height"/);
	assert.match(html, /16:9", 832, 480/);
	assert.match(html, /9:16", 480, 832/);
	assert.match(html, /function applyFrameChoice/);
	// The studio's interview is the worker's (interview-job.mjs runInterviewJob), with the form's frame.
	assert.match(panel, /await runInterviewJob\(\s*\{ jobId: job\.id, tool: "editor_interview", args \}/);
	assert.doesNotMatch(panel, /function (bestInterviewPlate|composeInterviewPlate|joinInterviewClips|interviewFrame)\b/);
	assert.match(readFileSync("workers/gpu-panel/app-jobs.mjs", "utf8"), /for \(const key of \["aspectRatio", "width", "height",/);
});

test("the camera alternates between the two-shot and a single on the speaker", () => {
	const beats = [
		{ who: "left", start: "plate" },
		{ who: "right", start: "plate" },
		{ who: "left", start: "plate" },
		{ who: "right", start: "background" },
		{ who: "left", start: "plate", shot: "two" },
		{ who: "right", start: "plate" },
	];
	assert.deepEqual(interviewShotPlan(beats), ["two", "close", "two", "two", "two", "close"]);
	// The single is a window on the speaker's own half of the 1.5x plate,
	// in the clip's aspect, holding one person alone.
	const frame = { width: 832, height: 480 };
	const left = interviewCloseCrop(1248, 736, "left", frame);
	const right = interviewCloseCrop(1248, 736, "right", frame);
	assert.deepEqual(left, { x: 49, y: 74, width: 600, height: 346 });
	assert.deepEqual(right, { x: 599, y: 74, width: 600, height: 346 });
	assert.ok(left.x + left.width <= 1248 * 0.53, "the left single stays off the right person");
	assert.ok(right.x >= 1248 * 0.47, "the right single stays off the left person");
	assert.ok(Math.abs(left.width / left.height - 832 / 480) < 0.02);
	// A plate no larger than the clip has nothing to crop.
	assert.equal(interviewCloseCrop(832, 480, "left", frame), null);
	assert.ok(INTERVIEW_SPEECH_TAIL_SEC > 0.5);
	assert.equal(INTERVIEW_UPSCALE, 2);
});

test("a long answer is split into chunks Wan can hold, at sentence and clause breaks", () => {
	assert.deepEqual(splitInterviewLine("What brings you downtown today?"), ["What brings you downtown today?"]);
	const chunks = splitInterviewLine(
		"I'm meeting a friend for lunch, and then we're going to the market. After that, maybe a coffee.",
	);
	assert.ok(chunks.length >= 2, chunks.join(" | "));
	for (const chunk of chunks) assert.ok(chunk.split(/\s+/).length <= 9, chunk);
	assert.equal(chunks.join(" "), "I'm meeting a friend for lunch, and then we're going to the market. After that, maybe a coffee.");
	// A run of words with no punctuation splits in balanced halves, never a stub at the end.
	const run = splitInterviewLine("one two three four five six seven eight nine ten eleven twelve");
	assert.deepEqual(run, ["one two three four five six", "seven eight nine ten eleven twelve"]);
	// Job 6b07e3d6's line: a ten-word clause past the cap used to leave "flowers." alone (0.7 s, a render and an upscale).
	assert.deepEqual(splitInterviewLine("Lunch with an old friend, and then I am off to the market for flowers."), ["Lunch with an old friend, and then", "I am off to the market for flowers."]);
	// One chunk more is worth it when every break then falls on a sentence or clause end.
	assert.deepEqual(chunks, ["I'm meeting a friend for lunch,", "and then we're going to the market.", "After that, maybe a coffee."]);
	for (const chunk of splitInterviewLine("I think the city has changed a great deal since I moved here twenty years ago and it keeps changing")) {
		assert.ok(chunk.split(/\s+/).length >= INTERVIEW_CHUNK_MIN_WORDS, chunk);
	}
	assert.equal(INTERVIEW_CHUNK_MIN_WORDS, 3);
	assert.deepEqual(splitInterviewLine(""), []);
	assert.ok(INTERVIEW_CHUNK_TAIL_SEC < INTERVIEW_SPEECH_TAIL_SEC);
});

test("eye lines, the held mic, reactions, chained two-shots, the push-in and the voice chain", () => {
	assert.match(characterStillPrompt("a reporter", "left"), /viewer's right/);
	assert.match(characterStillPrompt("a reporter", "right"), /viewer's left/);
	assert.doesNotMatch(characterStillPrompt("a reporter"), /viewer's/);
	assert.match(interviewPlacePrompt(), /microphone is held out between them/);
	assert.match(interviewReactionMotion("left"), /person on the left, who listens/);
	assert.match(interviewReactionMotion("left"), /toward the right edge of the frame where the person speaking stands/);
	assert.match(interviewReactionMotion("right"), /toward the left edge/);
	assert.doesNotMatch(interviewReactionMotion("left"), /\bno\b|\bnobody\b|\bdo not\b|\bnever\b/i);
	assert.ok(INTERVIEW_REACTION_SEC >= 1 && INTERVIEW_REACTION_SEC <= 2);
	assert.deepEqual([0, 1, 2, 3, 4].map(interviewTwoShotStart), ["plate", "chain", "chain", "plate", "chain"]);
	assert.ok(interviewPushAmount("two") > interviewPushAmount("close"));
	// 2.3 s at 16 fps is 37 frames: the push ends on frame 37 (on is 1-based in zoompan).
	const filter = interviewPushFilter(2.3, 0.03, 1664, 960);
	assert.equal(filter, "zoompan=z='(1+0.03*min((on-1)/36,1))':x='(iw-iw/zoom)*0.5':y='(ih-ih/zoom)*0.5':d=1:s=1664x960:fps=16");
	assert.match(interviewPushFilter(2.3, 0.03, 1664, 960, 32), /min\(\(on-1\)\/73,1\)/);
	assert.match(interviewVoiceFilter(), /^loudnorm=I=-16/);
	assert.equal(INTERVIEW_UPSCALE_PASS, 4);
	assert.equal(INTERVIEW_UPSCALE_MODEL, "realesrgan-x4plus");
	// A face-centred single keeps the window size and puts the face in the upper third.
	const frame = { width: 832, height: 480 };
	const atFace = interviewCloseCropAtFace(1248, 736, { x: 700, y: 140, w: 120, h: 150 }, frame, "right");
	// With the other face unknown the window stays on the right half, and
	// tightens to 0.84 of the base to move the face off the near edge.
	assert.deepEqual(atFace, { x: 587, y: 122, width: 504, height: 290 });
	const leftFace = interviewCloseCropAtFace(1248, 736, { x: 430, y: 140, w: 120, h: 150 }, frame, "left");
	assert.deepEqual(leftFace, { x: 157, y: 122, width: 504, height: 290 });
	assert.equal(interviewCloseCropAtFace(1248, 736, null, frame, "left"), null);
	// Look room: with the other face known the window reaches past the plate's
	// middle up to that face, so the speaker moves toward the far third and
	// the other person's shoulder and the mic may enter the near edge.
	const woman = { x: 726, y: 140, w: 70, h: 90 };
	const reporter = { x: 427, y: 140, w: 70, h: 90 };
	const room = interviewCloseCropAtFace(1248, 736, woman, frame, "right", reporter);
	assert.ok(room, "a window");
	assert.ok(room.x >= reporter.x + reporter.w, "the reporter's face stays out");
	assert.ok(room.x < 1248 * 0.47, "the window reaches past the middle");
	const pos = (woman.x + woman.w / 2 - room.x) / room.width;
	const alone = interviewCloseCropAtFace(1248, 736, woman, frame, "right");
	assert.ok(alone, "a window without the other face");
	const posOld = (woman.x + woman.w / 2 - alone.x) / alone.width;
	assert.ok(pos > posOld + 0.1, `face at ${pos.toFixed(2)} of the window, was ${posOld.toFixed(2)}`);
	assert.ok(room.width >= 600 * 0.84);
	assert.ok(Math.abs(room.width / room.height - 832 / 480) < 0.02);
	// The runner hands the other face in (the studio runs the same one).
	assert.match(readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8"), /interviewCloseCropAtFace\(size\.width, size\.height, face, frame, who, other\)/);
});

test("the options: establishing shot, J-cut, plate candidates and the fan-out share one parser", () => {
	assert.deepEqual(interviewOptions({}), { openingSec: 0, jcut: true, plateCandidates: INTERVIEW_PLATE_CANDIDATES_DEFAULT, parallel: true, stillCache: true });
	assert.equal(interviewOptions({ opening: true }).openingSec, INTERVIEW_OPENING_SEC_DEFAULT);
	assert.equal(interviewOptions({ openingSec: "1.5" }).openingSec, 1.5);
	assert.equal(interviewOptions({ openingSec: 9 }).openingSec, 3);
	assert.equal(interviewOptions({ openingSec: 0, opening: true }).openingSec, 0);
	assert.equal(interviewOptions({ jcut: "false" }).jcut, false);
	assert.equal(interviewOptions({ jcut: false }).jcut, false);
	assert.equal(interviewOptions({ plateCandidates: "1" }).plateCandidates, 1);
	assert.equal(interviewOptions({ plateCandidates: 7 }).plateCandidates, 3);
	assert.equal(interviewOptions({ parallel: "off" }).parallel, false);
	// The form posts strings; the MCP tool posts numbers and booleans. Same result.
	assert.deepEqual(interviewOptions({ openingSec: "1.5", jcut: "true", plateCandidates: "3", parallel: "true" }), interviewOptions({ openingSec: 1.5, jcut: true, plateCandidates: 3, parallel: true }));
});

test("the establishing shot pulls out over its length to the whole plate, then fades up", () => {
	const filter = interviewOpeningFilter(1.5, 1664, 960);
	assert.match(filter, /^zoompan=z='\(1\.1111\+-0\.1111\*min\(\(on-1\)\/23,1\)\)'/);
	assert.match(filter, /x='\(iw-iw\/zoom\)\*0\.6'/);
	assert.match(filter, /:d=1:s=1664x960:fps=16,fade=t=in:st=0:d=0\.3$/);
});

test("every size drift is a zoompan, since crop reads its width and height once", () => {
	// Job17 (2026-11-05): the opener's frames did not change at all; crop moves only x and y per frame.
	const src = readFileSync("workers/ai-image-video/src/interview.mjs", "utf8");
	assert.doesNotMatch(src, /crop=w='floor\(iw/);
	const z = interviewZoomFilter({ durationSec: 1, fps: 16, width: 100, height: 50, zoom: [1.25, 1], x: [0.65, 0.35], y: [0.45, 0.45] });
	assert.equal(z, "zoompan=z='(1.25+-0.25*min((on-1)/15,1))':x='(iw-iw/zoom)*(0.65+-0.3*min((on-1)/15,1))':y='(ih-ih/zoom)*0.45':d=1:s=100x50:fps=16");
	assert.equal(interviewZoomFilter({ durationSec: 0.05, fps: 16, width: 4, height: 2, zoom: [1, 1] }), "zoompan=z='1':x='(iw-iw/zoom)*0.5':y='(ih-ih/zoom)*0.5':d=1:s=4x2:fps=16");
	// The push-in and the place cutaway run at Wan's 16 (no frame interpolation since D20).
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	for (const code of [worker]) {
		assert.match(code, /interviewPushFilter\(dur, interviewPushAmount\(shot\), target\.width, target\.height, INTERVIEW_FPS\)/);
	}
	assert.match(worker, /interviewCutawayFilter\(INTERVIEW_CUTAWAY_SEC, output\.width, output\.height, INTERVIEW_FPS\)/);
});

test("a J-cut takes its lead from the clip before and pads its own tail, so audio and video stay the same length", () => {
	const items = [
		{ durationSec: 2.5, jcut: false },
		{ durationSec: 3, jcut: true },
		{ durationSec: 1.2, jcut: false },
		{ durationSec: 0.4, jcut: true },
	];
	const plan = interviewJoinPlan(items, INTERVIEW_JCUT_SEC);
	assert.equal(plan[0].trimSec, INTERVIEW_JCUT_SEC);
	assert.equal(plan[1].leadSec, INTERVIEW_JCUT_SEC);
	assert.equal(plan[1].padSec, INTERVIEW_JCUT_SEC);
	assert.equal(plan[1].startSec, 2.5);
	assert.equal(plan[2].startSec, 5.5);
	// Too short a clip for a lead keeps a straight cut.
	assert.equal(plan[3].leadSec, 0);
	assert.equal(plan[2].trimSec, 0);
	const audioLen = plan.reduce((sum, row) => sum + row.durationSec - row.trimSec + row.padSec, 0);
	const videoLen = plan.reduce((sum, row) => sum + row.durationSec, 0);
	assert.ok(Math.abs(audioLen - videoLen) < 1e-9);
	const filter = interviewJoinFilter(plan);
	assert.match(filter, /^\[0:v\]\[1:v\]\[2:v\]\[3:v\]concat=n=4:v=1:a=0,fps=16\[v\];/);
	assert.match(filter, /\[0:a\]atrim=0:2\.300,asetpts=PTS-STARTPTS\[a0\]/);
	assert.match(filter, /\[1:a\]apad=pad_dur=0\.200\[a1\]/);
	assert.match(filter, /\[2:a\]anull\[a2\]/);
	assert.match(filter, /\[a0\]\[a1\]\[a2\]\[a3\]concat=n=4:v=0:a=1\[a\]$/);
	// No J-cut: nothing is trimmed or padded.
	const straight = interviewJoinPlan(items, 0);
	assert.ok(straight.every((row) => row.trimSec === 0 && row.padSec === 0 && row.leadSec === 0));
	// A first clip never leads: there is nothing before it.
	assert.equal(interviewJoinPlan([{ durationSec: 3, jcut: true }], INTERVIEW_JCUT_SEC)[0].leadSec, 0);
});

test("caption cues come from the voiced visemes, and the SRT closes overlaps", () => {
	const events = [
		{ t: 0, d: 0.3, v: "sil" },
		{ t: 0.3, d: 0.1, v: "aa" },
		{ t: 0.4, d: 0.2, v: "PP" },
		{ t: 1.4, d: 0.15, v: "E" },
		{ t: 1.55, d: 0.5, v: "sil" },
	];
	assert.deepEqual(interviewCueWindow(events, 2.3), { onsetSec: 0.3, endSec: 1.55 });
	assert.deepEqual(interviewCueWindow([], 2.3, 0.7), { onsetSec: 0, endSec: 1.6 });
	const srt = interviewSrt([
		{ startSec: 1.5, endSec: 3.2, text: "What brings you downtown today?" },
		{ startSec: 3.1, endSec: 5.04, text: "Lunch with a friend." },
	]);
	assert.equal(
		srt,
		"1\n00:00:01,500 --> 00:00:03,050\nWhat brings you downtown today?\n\n2\n00:00:03,100 --> 00:00:05,040\nLunch with a friend.\n",
	);
	assert.equal(interviewSrt([]), "");
});

test("the plate score keeps two faces on their own halves at a good size, and rejects one face answering both hints", () => {
	const size = { width: 1248, height: 736 };
	const good = interviewPlateScore(size, { x: 300, y: 120, w: 140, h: 160 }, { x: 800, y: 130, w: 150, h: 165 });
	const swapped = interviewPlateScore(size, { x: 800, y: 130, w: 150, h: 165 }, { x: 300, y: 120, w: 140, h: 160 });
	const sameFace = interviewPlateScore(size, { x: 300, y: 120, w: 140, h: 160 }, { x: 300, y: 120, w: 140, h: 160 });
	const oneMissing = interviewPlateScore(size, { x: 300, y: 120, w: 140, h: 160 }, null);
	const tiny = interviewPlateScore(size, { x: 300, y: 120, w: 30, h: 36 }, { x: 800, y: 130, w: 32, h: 38 });
	assert.ok(good > swapped && good > sameFace && good > oneMissing && good > tiny, JSON.stringify({ good, swapped, sameFace, oneMissing, tiny }));
	assert.ok(sameFace < 0);
	assert.equal(interviewPlateScore(size, null, null), -100);
	assert.ok(oneMissing > interviewPlateScore(size, null, null));
});

test("a line on another box carries the plate and the stills, starts from the plate, and loses the parent's pin", () => {
	const child = interviewLineJobArgs(
		{ leftPrompt: "a reporter", rightPrompt: "a woman", beats: [{ text: "x" }], __instanceId: "clore-1", __parallelBoxes: 2, parallel: true, width: 832, height: 480, __boxTest: "t" },
		{ index: 2, beat: { who: "right", text: "Lunch.", start: "plate", shot: "" }, shot: "close", plateUrl: "https://a/p.png", leftUrl: "https://a/l.png", rightUrl: "https://a/r.png", frame: { width: 832, height: 480 }, output: { width: 1664, height: 960 }, parentJobId: "job-1" },
	);
	assert.equal(child.beats, undefined);
	assert.equal(child.__instanceId, undefined);
	assert.equal(child.__parallelBoxes, undefined);
	assert.equal(child.parallel, undefined);
	assert.equal(child.leftPrompt, "a reporter");
	assert.equal(child.__boxTest, "t");
	assert.equal(child.__parentJobId, "job-1");
	assert.equal(child.__comfyJob, true);
	assert.equal(child.__workerOnly, true);
	assert.deepEqual(child.__line.beat, { who: "right", text: "Lunch.", start: "plate", shot: "" });
	assert.equal(child.__line.shot, "close");
	assert.equal(child.__line.index, 2);
	assert.equal(child.__line.plateUrl, "https://a/p.png");
});

test("each plate candidate samples at its own seed, on the 3090 worker and in the studio", () => {
	// The locked compose graph has one fixed seed, so three draws with the
	// same pictures were one picture (c0a98802). Candidate 0 keeps the graph's
	// seed, the others step away from it.
	const seeds = [0, 1, 2].map(interviewPlateSeed);
	assert.equal(new Set(seeds).size, 3);
	assert.equal(seeds[0], 1);
	assert.equal(interviewPlateSeed("x"), 1);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /composePlateOnce\([^)]*runStill, interviewPlateSeed\(n\)\)/);
	assert.match(worker, /\.\.\.\(seed > 0 \? \{ seed \} : \{\}\)/);
});

test("a redo renders the lines named and keeps the rest from the earlier result", () => {
	const prior = [
		{ index: 0, clips: [{ url: "https://x/l0.mp4", kind: "speech", durationSec: 2 }] },
		{ index: 1, clips: [{ url: "https://x/l1a.mp4" }, { url: "https://x/l1b.mp4" }] },
		{ index: 2, clips: [{ url: "https://x/l2.mp4" }] },
	];
	// Nothing named: the whole interview, nothing kept.
	assert.deepEqual(interviewRedoPlan({}, 3), { render: [0, 1, 2], reuse: {} });
	// Line 3 (1-based, as the progress messages count) renders; 1 and 2 are kept.
	const plan = interviewRedoPlan({ lines: [3], priorLines: prior }, 3) as { render: number[]; reuse: Record<string, unknown[]> };
	assert.deepEqual(plan.render, [2]);
	assert.deepEqual(Object.keys(plan.reuse), ["0", "1"]);
	assert.equal(plan.reuse["1"].length, 2);
	// Strings and repeats from a form; out-of-range numbers dropped.
	assert.deepEqual(interviewRedoPlan({ lines: "2, 2, 9", priorLines: prior }, 3).render, [1]);
	// A kept line without clips is refused rather than drawn again by surprise.
	assert.throws(() => interviewRedoPlan({ lines: [1], priorLines: prior.slice(0, 2) }, 3), /Line 3 has no earlier clips/);
	assert.throws(() => interviewRedoPlan({ lines: [1], priorLines: [{ index: 1, clips: [{ url: "" }] }] }, 2), /Line 2 has no earlier clips/);
});

test("the cut list names where each clip starts, and both runners publish every line's clips", () => {
	const items = [
		{ line: -1, kind: "opening", shot: "wide", durationSec: 1.5, text: "", jcut: false },
		{ line: 0, kind: "speech", shot: "two", durationSec: 2.0, text: "Hi", jcut: false },
		{ line: 1, kind: "speech", shot: "close", durationSec: 3.0, text: "Hello", jcut: true },
		{ line: 1, kind: "reaction", shot: "close", durationSec: 1.2, text: "", jcut: false },
	];
	const plan = interviewJoinPlan(items, 0);
	const cuts = interviewCuts(items, plan);
	assert.deepEqual(
		cuts.map((cut) => [cut.atSec, cut.line, cut.kind]),
		[
			[0, -1, "opening"],
			[1.5, 0, "speech"],
			[3.5, 1, "speech"],
			[6.5, 1, "reaction"],
		],
	);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	// Each clip carries its line and whether the photo upscaler ran; the
	// parent uploads its own lines like a child does; a kept plate skips the
	// compose; a redo's kept lines come down instead of rendering.
	assert.match(worker, /line: i,\n\t{3}kind: "speech"/);
	assert.match(worker, /sharpened,\n\t{3}\.\.\.\(yaw != null \? \{ yaw \} : \{\}\),\n\t{3}\.\.\.\(rerolled \? \{ rerolled \} : \{\}\),\n\t{3}\.\.\.\(reroll \? \{ reroll \} : \{\}\),\n\t{3}\.\.\.\(c === 0 && singleStill \? \{ singleStill \} : \{\}\),\n\t{2}\}\);/);
	assert.match(worker, /byLine\[i\] = await publishLine\(deps, i, clips\)/);
	assert.match(worker, /perLine\[index\] = await publishLine\(deps, index, clips\)/);
	assert.match(worker, /plateUrl \? await materialize\(plateUrl/);
	assert.match(worker, /interviewRedoPlan\(\{ lines: args\.lines, priorLines: args\.priorLines \}, beats\.length\)/);
	assert.match(worker, /lines: describeLines\(byLine\)/);
	assert.match(worker, /cuts: interviewCuts\(items, plan\)/);
	// The studio keeps the worker's lines and cuts, and still uploads each clip for an account job.
	const studio = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(studio, /job\.cuts = Array\.isArray\(result\.cuts\) \? result\.cuts : null/);
	assert.match(studio, /job\.lineClips = \(Array\.isArray\(result\.lines\)/);
	assert.match(studio, /part\(`line-\$\{row\.index\}-\$\{k\}`, path, "video\/mp4", "mp4"\)/);
	const panel = readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8");
	// A redo is "Render changes": the kept lines' source and a keep map, since 2026-11-05.
	assert.match(panel, /keep,\n\t{4}beats: beatPayload\(beats\),/);
	assert.match(panel, /editorAddMarker\(\{ op: "add", time: at, label \}\)/);
	assert.match(panel, /editorSetMediaThumbnail\(\{ mediaId: placed\.mediaId, url: plate \}\)/);
});

test("the yaw reads the nose against the eyes, and a single turned past the limit is drawn again once at its own seed", () => {
	// Five points: left eye, right eye, nose, mouth corners. Straight on, the
	// nose sits between the eyes; at 45 degrees it is about 0.8 of half the
	// eye spacing off; past profile it clears an eye.
	const eyes = [[100, 50], [140, 50]];
	assert.equal(faceYaw([...eyes, [120, 70], [110, 90], [130, 90]]), 0);
	assert.equal(faceYaw([...eyes, [136, 70], [110, 90], [130, 90]]), 0.8);
	assert.equal(faceYaw([...eyes, [98, 70], [110, 90], [130, 90]]), -1.1);
	assert.equal(faceYaw(null), null);
	assert.equal(faceYaw([[1, 1], [1, 1], [1, 1]]), null);
	// The stills look a little toward each other on purpose: 20 degrees passes.
	assert.equal(INTERVIEW_YAW_LIMIT, 0.75);
	assert.equal(interviewFaceTurned([0.3, 0.2]), false);
	assert.equal(interviewFaceTurned([0.9, 0.8]), true);
	assert.equal(interviewFaceTurned([-1.4, 0.3]), true);
	assert.equal(interviewFaceTurned([]), false);
	assert.deepEqual(interviewYawSampleTimes(2.4), [1.2, 2.3]);
	// The re-roll seed is positive, its own per line and chunk, and never the graph's seed 0.
	assert.ok(interviewRerollSeed(0, 0) > 0);
	assert.notEqual(interviewRerollSeed(0, 0), interviewRerollSeed(0, 1));
	assert.notEqual(interviewRerollSeed(1, 0), interviewRerollSeed(0, 0));
	for (const file of ["workers/ai-image-video/src/interview-job.mjs"]) {
		const source = readFileSync(file, "utf8");
		assert.match(source, /if \(shot === "close"\) \{[\s\S]*interviewFaceTurned\(yaws\)/, file);
		assert.match(source, /draw\(interviewRerollSeed\(i, c\)\)/, file);
		assert.match(source, /againYaw <= yaw/, file);
		assert.match(source, /\.\.\.\(seed \? \{ seed \} : \{\}\)/, file);
		assert.match(source, /rerolled/, file);
	}
	// The detector keeps the five points on its box.
	assert.match(readFileSync("workers/ai-image-video/src/face-box.mjs", "utf8"), /kps/);
});

test("a long answer cuts away to the listener or to a drift on the place, by the line, and both runners draw it", () => {
	// A two-shot or a one-chunk answer has no cutaway.
	assert.equal(interviewCutaway({ line: 1, chunk: 0, chunks: 2, shot: "two" }), null);
	assert.equal(interviewCutaway({ line: 1, chunk: 0, chunks: 1, shot: "close" }), null);
	// Singles fall on every other line: lines 1 and 3 (the usual plan) alternate.
	assert.equal(interviewCutaway({ line: 1, chunk: 0, chunks: 2, shot: "close" }), "reaction");
	assert.equal(interviewCutaway({ line: 3, chunk: 0, chunks: 2, shot: "close" }), "place");
	assert.equal(interviewCutaway({ line: 5, chunk: 0, chunks: 2, shot: "close" }), "reaction");
	// Three chunks or more: the other one after the second chunk, nothing after that.
	assert.equal(interviewCutaway({ line: 1, chunk: 1, chunks: 3, shot: "close" }), "place");
	assert.equal(interviewCutaway({ line: 3, chunk: 1, chunks: 3, shot: "close" }), "reaction");
	assert.equal(interviewCutaway({ line: 1, chunk: 1, chunks: 2, shot: "close" }), null);
	assert.equal(interviewCutaway({ line: 1, chunk: 2, chunks: 4, shot: "close" }), null);
	// The place drift is the opener's move reversed: it opens up and moves left, no fade.
	const filter = interviewCutawayFilter(INTERVIEW_CUTAWAY_SEC, 1664, 960);
	assert.match(filter, /^zoompan=z='\(1\.1364\+-0\.0494\*min/);
	assert.match(filter, /x='\(iw-iw\/zoom\)\*\(0\.65\+-0\.3\*min/);
	assert.match(filter, /s=1664x960:fps=16$/);
	assert.match(interviewCutawayFilter(INTERVIEW_CUTAWAY_SEC, 1664, 960, 32), /fps=32$/);
	assert.doesNotMatch(filter, /fade/);
	assert.equal(INTERVIEW_CUTAWAY_SEC, INTERVIEW_REACTION_SEC);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /const cutaway = interviewCutaway\(\{ line: i, chunk: c, chunks: chunks\.length, shot \}\)/);
	assert.match(worker, /cutaway === "place"[\s\S]*placeCutaway\(tools, i, c\)/);
	assert.match(worker, /cutaway === "reaction"/);
	assert.match(worker, /kind: "place"/);
	// A line on another box gets the place too; the opener shares the sharpened still.
	assert.match(worker, /backgroundUrl,\s*frame,\s*output,\s*parentJobId: job\.jobId/);
	assert.match(worker, /line\.backgroundUrl/);
	assert.match(worker, /openingClip\(tools, output, options\.openingSec\)/);
	const child = interviewLineJobArgs({}, { index: 0, beat: {}, backgroundUrl: "https://a/bg.png" });
	assert.equal(child.__line.backgroundUrl, "https://a/bg.png");
	// The panel labels the marker.
	assert.match(readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8"), /cut\.kind === "place" \? " place"/);
});

test("a portrait frame draws the place with its own wrapper", () => {
	assert.equal(isPortraitFrame({ width: 480, height: 832 }), true);
	assert.equal(isPortraitFrame({ width: 832, height: 480 }), false);
	assert.equal(isPortraitFrame({ width: 480, height: 480 }), false);
	assert.equal(isPortraitFrame(null), false);
	const landscape = backgroundStillPrompt("a city street", { width: 832, height: 480 });
	const portrait = backgroundStillPrompt("a city street", { width: 480, height: 832 });
	assert.equal(landscape, backgroundStillPrompt("a city street"));
	assert.notEqual(portrait, landscape);
	assert.match(portrait, /^a city street, /);
	assert.match(portrait, /filling the frame to the top/);
	assert.match(portrait, /lowest part of the frame/);
	assert.match(portrait, /eye level/);
	// Positive wording only: the exclusions stay in the negative.
	assert.doesNotMatch(portrait, /\bno\b|\bnot\b|without/);
	assert.equal(backgroundStillPrompt("", { width: 480, height: 832 }), "");
	assert.match(readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8"), /backgroundStillPrompt\(prompt, frame\)/);
});

test("plate candidates go across boxes as child rows with their own seeds, and the parent keeps the best score", () => {
	const child = interviewPlateJobArgs(
		{ leftPrompt: "a reporter", beats: [{ text: "x" }], __instanceId: "clore-1", __parallelBoxes: 2, parallel: true, plateCandidates: 3, __boxTest: "t" },
		{ index: 2, seed: interviewPlateSeed(2), backgroundUrl: "https://a/bg.png", leftUrl: "https://a/l.png", rightUrl: "https://a/r.png", frame: { width: 832, height: 480 }, parentJobId: "job-1" },
	);
	assert.equal(child.beats, undefined);
	assert.equal(child.__instanceId, undefined);
	assert.equal(child.plateCandidates, undefined);
	assert.equal(child.leftPrompt, "a reporter");
	assert.equal(child.__parentJobId, "job-1");
	assert.equal(child.__comfyJob, true);
	assert.equal(child.__workerOnly, true);
	assert.deepEqual(child.__plate, { index: 2, seed: 3, backgroundUrl: "https://a/bg.png", leftUrl: "https://a/l.png", rightUrl: "https://a/r.png", frame: { width: 832, height: 480 } });
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /if \(job\.args\?\.__plate\) return runInterviewPlateJob\(job, deps\)/);
	// Candidates 2 and 3 are offered; the first is composed here; any candidate nobody took is claimed here.
	assert.match(worker, /for \(let n = 1; n < candidates; n\+\+\) indexes\.push\(n\)/);
	assert.match(worker, /await composeHere\(0\)/);
	assert.match(worker, /deps\.claimJob\(spawnedFor\.get\(n\), `Plate candidate/);
	assert.match(worker, /scored\.sort\(\(a, b\) => b\.score - a\.score \|\| a\.index - b\.index\)/);
	// The child returns the picture with its score; the controller patches it.
	assert.match(worker, /return \{ plateIndex: n, plateUrl: url, score \}/);
	assert.match(readFileSync("workers/ai-image-video/src/controller.mjs", "utf8"), /Number\.isInteger\(interview\.plateIndex\) && interview\.plateUrl/);
	// Only when the fleet can take them and more than one candidate is asked for.
	assert.match(worker, /across: spawnable && options\.plateCandidates > 1/);
});

test("the still cache keys the graph and its inputs, and the option turns it off on both runners", () => {
	const text = stillCacheText({ workflow: "txt2img", digest: "abc", inputs: { width: 768, prompt: "a reporter", height: 1152, image1: "/tmp/x.png", negative: "" }, pictures: [{ key: "image1", digest: "d1" }] });
	const parsed = JSON.parse(text) as { v: number; workflow: string; digest: string; scalars: Record<string, unknown>; pictures: string[][] };
	assert.equal(parsed.workflow, "txt2img");
	assert.equal(parsed.digest, "abc");
	// Scalars in key order, pictures by digest, never by path.
	assert.deepEqual(Object.keys(parsed.scalars), ["height", "negative", "prompt", "width"]);
	assert.equal((parsed.scalars as { image1?: unknown }).image1, undefined);
	assert.deepEqual(parsed.pictures, [["image1", "d1"]]);
	assert.doesNotMatch(text, /\/tmp\/x\.png/);
	// The same inputs in another order are the same text; a word changed is not.
	assert.equal(text, stillCacheText({ workflow: "txt2img", digest: "abc", inputs: { negative: "", height: 1152, prompt: "a reporter", width: 768, image1: "/tmp/y.png" }, pictures: [{ key: "image1", digest: "d1" }] }));
	assert.notEqual(text, stillCacheText({ workflow: "txt2img", digest: "abc", inputs: { width: 768, prompt: "a reporter in a hat", height: 1152 }, pictures: [{ key: "image1", digest: "d1" }] }));
	assert.notEqual(text, stillCacheText({ workflow: "txt2img", digest: "zzz", inputs: { width: 768, prompt: "a reporter", height: 1152 }, pictures: [{ key: "image1", digest: "d1" }] }));
	// On by default, off with the usual spellings.
	assert.equal(interviewOptions({}).stillCache, true);
	assert.equal(interviewOptions({ stillCache: "false" }).stillCache, false);
	assert.equal(interviewOptions({ stillCache: false }).stillCache, false);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /stillRunner\(deps, \{ cache: options\.stillCache \}\)/);
	assert.match(worker, /store\.lookup\(key, "png"\)/);
	assert.match(worker, /store\.put\(hit\.putUrl, made\.bytes, "image\/png"\)/);
	assert.match(readFileSync("workers/ai-image-video/src/controller.mjs", "utf8"), /stillCache: stillCacheClient\(job\.uploadUrl\)/);
	// The studio hands the worker's runner a cache on its own disk.
	const studio = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(studio, /stillCache: localStillCache/);
	assert.match(studio, /existsSync\(file\) \? \{ url: localFileUrl\(file\) \} : \{ putUrl: file \}/);
	// The route answers a cache key with the url or a signed PUT, under the user's own folder.
	const route = readFileSync("app/api/worker/artifact/route.ts", "utf8");
	assert.match(route, /searchParams\.get\("cache"\)/);
	assert.match(route, /fleet\/\$\{userId\}\/cache\/\$\{key\}\.\$\{ext\}/);
	assert.match(route, /\^\[a-f0-9\]\{64\}\$/);
	// The option reaches the MCP tool, the studio's field list and the panel.
	assert.match(readSource("lib/mcp/tools/editor.ts"), /stillCache: \{ type: "boolean"/);
	assert.match(readFileSync("workers/gpu-panel/mcp-jobs.mjs", "utf8"), /"plateCandidates", "stillCache"/);
	assert.match(readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8"), /setStillCache/);
	// The studio page has its own Redo buttons and route.
	assert.match(readFileSync("workers/gpu-panel/gpu-panel.html", "utf8"), /data-redo=/);
	assert.match(studio, /jobs\\\/\(\[a-f0-9\]\+\)\\\/redo\$/);
	assert.match(studio, /function redoInterviewLine/);
});

test("a cutaway lays its picture over the next chunk while that chunk's sound plays, or is dropped when the chunk is too short", () => {
	const items = [
		{ line: 0, kind: "speech", durationSec: 2, jcut: false },
		{ line: 1, kind: "speech", durationSec: 1.28, jcut: true },
		{ line: 1, kind: "reaction", durationSec: 1.06, jcut: false },
		{ line: 1, kind: "speech", durationSec: 1.75, jcut: false },
		{ line: 1, kind: "place", durationSec: 1.2, jcut: false },
		{ line: 1, kind: "speech", durationSec: 1.4, jcut: false },
	];
	assert.ok(isInterviewCutaway(items[2]) && isInterviewCutaway(items[4]) && !isInterviewCutaway(items[3]));
	const plan = interviewJoinPlan(items, INTERVIEW_JCUT_SEC);
	// The reaction keeps its picture and loses its sound; the chunk under it
	// starts its sound at the reaction's start and its picture 1.06 s in.
	assert.equal(plan[2].silent, true);
	assert.equal(plan[2].drop, false);
	assert.equal(plan[3].skipSec, 1.06);
	assert.equal(plan[3].leadSec, 1.06);
	assert.equal(plan[3].audioSec, 1.75);
	assert.ok(Math.abs(plan[3].durationSec - 0.69) < 1e-9);
	assert.ok(Math.abs(plan[3].startSec - (plan[2].startSec + 1.06)) < 1e-9);
	// A 1.4 s chunk cannot lose 1.2 s of picture and keep a rest: the place cut is dropped, no silent hole.
	assert.equal(plan[4].drop, true);
	assert.equal(plan[4].durationSec, 0);
	assert.ok(Math.abs(plan[5].startSec - plan[4].startSec) < 1e-9);
	assert.equal(plan[5].skipSec, 0);
	assert.equal(INTERVIEW_OVERLAY_REST_SEC, 0.5);
	// Sound and picture stay the same length.
	const audioLen = plan.filter((row) => !row.drop && !row.silent).reduce((sum, row) => sum + row.audioSec - row.trimSec + row.padSec, 0);
	const videoLen = plan.reduce((sum, row) => sum + row.durationSec, 0);
	assert.ok(Math.abs(audioLen - videoLen) < 1e-9, `${audioLen} vs ${videoLen}`);
	const filter = interviewJoinFilter(plan);
	assert.match(filter, /^\[3:v\]trim=start=1\.060,setpts=PTS-STARTPTS\[v3\];\[0:v\]\[1:v\]\[2:v\]\[v3\]\[5:v\]concat=n=5:v=1:a=0,fps=16\[v\];/);
	assert.doesNotMatch(filter, /\[2:a\]|\[4:a\]|\[4:v\]/);
	assert.match(filter, /\[a0\]\[a1\]\[a3\]\[a5\]concat=n=4:v=0:a=1\[a\]$/);
	// The caption base (start minus lead) is the reaction's start, where the words resume; the dropped cut leaves no marker.
	const cuts = interviewCuts(items, plan);
	assert.deepEqual(cuts.map((cut) => cut.kind), ["speech", "speech", "reaction", "speech", "speech"]);
	assert.ok(Math.abs(plan[3].startSec - plan[3].leadSec - plan[2].startSec) < 1e-9);
	// A cutaway at the end of a line, or before another line, plays as before.
	const tail = interviewJoinPlan([{ line: 1, kind: "speech", durationSec: 2 }, { line: 1, kind: "reaction", durationSec: 1 }, { line: 2, kind: "speech", durationSec: 2 }], 0);
	assert.equal(tail[1].silent, false);
	assert.equal(tail[1].drop, false);
	assert.equal(tail[2].skipSec, 0);
});

test("a cue too short to read joins the one before, and the chunk after a cutaway starts fresh from the still", () => {
	const merged = interviewMergeShortCues([
		{ startSec: 3.6, endSec: 4.6, text: "Lunch with an old friend," },
		{ startSec: 6.1, endSec: 7.7, text: "and then I am off to the market for" },
		{ startSec: 7.9, endSec: 8.2, text: "flowers." },
	]);
	assert.deepEqual(merged, [
		{ startSec: 3.6, endSec: 4.6, text: "Lunch with an old friend," },
		{ startSec: 6.1, endSec: 8.2, text: "and then I am off to the market for flowers." },
	]);
	assert.equal(INTERVIEW_CUE_MIN_SEC, 0.7);
	assert.deepEqual(interviewMergeShortCues([{ startSec: 0, endSec: 0.3, text: "Hi" }]), [{ startSec: 0, endSec: 0.3, text: "Hi" }]);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /interviewSrt\(interviewMergeShortCues\(cues\)\)/);
	assert.match(worker, /chunkStart = cutaway \? start : await lastFrame\(/);
});

test("the listener's take must look toward the speaker, else it is drawn again and the better eye-line kept", () => {
	// The listener on the left turns toward the viewer's right: positive yaw.
	assert.equal(interviewListenerLooksAway([0.4, 0.5], "left"), false);
	assert.equal(interviewListenerLooksAway([0.02, 0.05], "left"), true);
	assert.equal(interviewListenerLooksAway([-0.5], "left"), true);
	assert.equal(interviewListenerLooksAway([-0.5], "right"), false);
	assert.equal(interviewListenerLooksAway([1.6], "left"), true);
	assert.equal(interviewListenerLooksAway([], "left"), false);
	// The score is the distance from the ideal turn; the wrong way is worst.
	assert.equal(interviewListenerScore([0.45], "left"), 0);
	assert.ok((interviewListenerScore([0.05], "left") ?? Infinity) < (interviewListenerScore([-0.3], "left") ?? -Infinity));
	assert.equal(interviewListenerScore([], "left"), null);
	for (const file of ["workers/ai-image-video/src/interview-job.mjs"]) {
		const source = readFileSync(file, "utf8");
		assert.match(source, /interviewListenerLooksAway\(yaws, other\)/, file);
		assert.match(source, /drawReaction\(interviewRerollSeed\(i, 50 \+ c\)\)/, file);
		assert.match(source, /after <= before/, file);
	}
});

test("the listener is drawn longer than the cut and the tail kept, and a re-roll leaves its reads on the clip", () => {
	// Job aa76eaaf's 1.2 s reaction from a still facing the lens stayed on the lens (yaw 0.03).
	assert.ok(INTERVIEW_REACTION_DRAW_SEC > INTERVIEW_REACTION_SEC);
	assert.deepEqual(interviewReactionKeep(2), { startSec: 0.8, durationSec: 1.2 });
	assert.deepEqual(interviewReactionKeep(2.0625), { startSec: 0.863, durationSec: 1.2 });
	// A draw shorter than the cut is kept whole; an unknown length keeps the cut's length from the start.
	assert.deepEqual(interviewReactionKeep(1), { startSec: 0, durationSec: 1 });
	assert.deepEqual(interviewReactionKeep(0), { startSec: 0, durationSec: 1.2 });
	assert.deepEqual(interviewReactionKeep(3, 0.5), { startSec: 2.5, durationSec: 0.5 });
	// The record tells a re-roll that lost from one that never ran or failed.
	assert.deepEqual(interviewRerollRecord({ firstYaw: 0.03, firstScore: 0.42, yaw: -0.3, score: 2.3 }), { kept: false, firstYaw: 0.03, firstScore: 0.42, yaw: -0.3, score: 2.3 });
	assert.deepEqual(interviewRerollRecord({ kept: true, firstYaw: 0.9, yaw: 0.4 }), { kept: true, firstYaw: 0.9, yaw: 0.4 });
	assert.deepEqual(interviewRerollRecord({ firstYaw: 0.03, error: new Error("Comfy down") }), { kept: false, firstYaw: 0.03, error: "Error: Comfy down" });
	assert.deepEqual(interviewRerollRecord(), { kept: false });
	for (const file of ["workers/ai-image-video/src/interview-job.mjs"]) {
		const source = readFileSync(file, "utf8");
		assert.match(source, /durationSec: INTERVIEW_REACTION_DRAW_SEC/, file);
		assert.doesNotMatch(source, /durationSec: INTERVIEW_REACTION_SEC,\n/, file);
		assert.match(source, /interviewReactionKeep\(/, file);
		assert.match(source, /"-ss", String\(keep\.startSec\), "-i", full, "-t", String\(keep\.durationSec\)/, file);
		// Both the single's and the listener's re-roll record their reads, kept or not.
		assert.match(source, /reroll = interviewRerollRecord\(\{ firstYaw: yaw, yaw: againYaw \}\)/, file);
		assert.match(source, /reactReroll = interviewRerollRecord\(\{ firstYaw: listenerYaw, firstScore: before, yaw: meanYaw\(againYaws\), score: after/, file);
		assert.match(source, /\.\.\.\(reroll \? \{ reroll \} : \{\}\)/, file);
		assert.match(source, /\.\.\.\(reactReroll \? \{ reroll: reactReroll \} : \{\}\)/, file);
	}
});

test("the listener's still is turned toward the speaker by the image editor before it is animated", () => {
	// Two 2 s draws from a still facing the lens stayed on the lens (jobs aa76eaaf, b0e20843).
	const left = interviewListenerStillPrompt("left");
	assert.match(left, /^Picture 1 is one person listening/);
	assert.match(left, /Turn the head clearly toward the right edge of the frame/);
	assert.match(interviewListenerStillPrompt("right"), /toward the left edge of the frame/);
	assert.match(left, /same face, hair, clothes, body, framing, background, light and camera position/);
	assert.doesNotMatch(left, /\bno\b|\bnot\b|\bnever\b|\bwithout\b/i);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	// The worker edits through the still runner (cache included) and both line builders hand it over.
	assert.match(worker, /async function turnedListener\(tools, listen, who, i\)/);
	assert.match(worker, /prompt: interviewListenerStillPrompt\(who\)/);
	assert.match(worker, /runStill: typeof runStill === "function" \? runStill : null/);
	assert.equal((worker.match(/const tools = lineTools\(\{ job, deps, dir, frame, output, left, right, leftPath, rightPath, plate, backgroundPath, report, runStill \}\)/g) || []).length, 2);
	assert.match(worker, /const runStill = stillRunner\(deps, \{ cache: interviewOptions\(args\)\.stillCache \}\);\n\t\tconst tools = lineTools\(/);
	for (const source of [worker]) {
		// The animation starts from the turned still, the crop stands in, and the clip says which.
		assert.match(source, /image: turned\?\.path \|\| listen,/);
		assert.match(source, /const listenerStill = turned \? \{ turned: true, \.\.\.\(turned\.yaw != null \? \{ yaw: turned\.yaw \} : \{\}\) \} : \{ turned: false \};/);
		assert.match(source, /reroll: reactReroll \} : \{\}\),\n\t+listenerStill,/);
	}
});

test("each chunk is drawn with a settle lead that is cut from picture and sound before the clip is used", () => {
	// Job a82d8e13: the held microphone turned, shrank and changed hands through the first seven frames of every chunk.
	assert.equal(INTERVIEW_SETTLE_SEC, 0.35);
	assert.equal(interviewDrawSeconds("one two three"), 4.35);
	assert.equal(interviewDrawSeconds(Array(30).fill("word").join(" ")), 8.35);
	assert.equal(interviewDrawSeconds("one two three", 0), 4);
	assert.deepEqual(interviewSettleTrimArgs("a.mp4", "b.mp4"), ["-y", "-ss", "0.350", "-i", "a.mp4", "-vf", nvencFitFilter(), "-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "14", "-b:v", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "b.mp4"]);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	for (const source of [worker]) {
		// The speech starts after the lead, the draw is that much longer, and the lead comes off the drawn take.
		assert.match(source, /durationSec: interviewDrawSeconds\(chunks\[c\]\),\n\t+speechStartSec: INTERVIEW_SETTLE_SEC,/);
		assert.match(source, /interviewSettleTrimArgs\(drawn, path\), 120_000\)/);
	}
	assert.match(worker, /await runFfmpeg\(interviewSettleTrimArgs\(drawn, path\), 120_000\);\n\t+return path;/);
});

test("the voices and clips show as they land, under their lines, before the final video", () => {
	// One entry per kind, line and chunk; voices before clips within a line; a redraw replaces.
	const parts: Record<string, unknown>[] = [];
	interviewAddPart(parts, { kind: "clip", line: 1, chunk: 0, url: "c10" });
	interviewAddPart(parts, { kind: "voice", line: 0, chunk: 1, url: "v01" });
	interviewAddPart(parts, { kind: "voice", line: 0, chunk: 0, url: "v00" });
	interviewAddPart(parts, { kind: "clip", line: 0, chunk: 0, url: "c00" });
	interviewAddPart(parts, { kind: "voice", line: 0, chunk: 0, url: "v00-again" });
	interviewAddPart(parts, { kind: "still", line: 0, url: "no" });
	interviewAddPart(parts, { kind: "still", part: "poster", url: "no" });
	interviewAddPart(parts, { kind: "clip", line: 2, url: "" });
	// The stills sit first, in drawing order, whenever they land; one per name.
	interviewAddPart(parts, { kind: "still", part: "plate", url: "s-plate" });
	interviewAddPart(parts, { kind: "still", part: "left", url: "s-left" });
	interviewAddPart(parts, { kind: "still", part: "left", url: "s-left-again" });
	assert.deepEqual(parts.map((p) => p.url), ["s-left-again", "s-plate", "v00-again", "v01", "c00", "c10"]);
	assert.equal(interviewPartKey({ kind: "clip", line: 2 }), "clip:2:0");
	assert.equal(interviewPartKey({ kind: "still", part: "right" }), "still:right");
	// A finished result reads back as the same pieces, its stills first.
	const fromResult = interviewPartsFromResult({
		stills: { plate: "p", left: "l", background: "" },
		voices: [{ kind: "voice", line: 0, chunk: 0, url: "v" }],
		lines: [{ index: 1, clips: [{ url: "a", kind: "speech", shot: "two", text: "hi", durationSec: 2 }, { url: "", kind: "reaction" }] }],
	});
	assert.deepEqual(fromResult.map((p) => [p.kind, p.part ?? p.line, p.chunk, p.url]), [["still", "left", undefined, "l"], ["still", "plate", undefined, "p"], ["voice", 0, 0, "v"], ["clip", 1, 0, "a"]]);
	assert.equal(fromResult[3].clipKind, "speech");
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	// Each still goes up the moment it is drawn (left, right, place, scene), the result keeps that url, and the controller uploads no second copy.
	assert.match(worker, /if \(shared\[part\]\) report\.part\(\{ kind: "still", part, url: shared\[part\] \}\);/);
	assert.match(worker, /await publishStill\("left", leftPath\);\n\t+await publishStill\("right", rightPath\);\n\t+const backgroundPath = await place\(/);
	assert.match(worker, /await publishStill\("background", backgroundPath\);/);
	assert.match(worker, /await compose\(backgroundPath, "plate-0\.png"\);\n\t+await publishStill\("plate", plate\);/);
	assert.match(worker, /\.\.\.\(shared\[still\.part\] \? \{ url: shared\[still\.part\] \} : \{\}\) \}\);/);
	assert.match(readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8"), /typeof still\.url === "string" && still\.url \? still\.url : await uploadPart\(`interview-\$\{still\.part\}`/);
	// Every chunk's voice goes up as soon as it is spoken, and every line's clips once published, on this box or another.
	assert.match(worker, /deps\.uploadPart\(`\$\{tag\}-voice`, await readFile\(wav\), "audio\/wav", "wav"\)/);
	assert.match(worker, /report\.part\(\{ kind: "voice", line: i, chunk: c, who, text: chunks\[c\], url: voiceUrl \}\)/);
	assert.match(worker, /perLine\[index\] = await publishLine\(deps, index, clips\);\n\t+announceClips\(report, index, perLine\[index\], who\);/);
	assert.match(worker, /byLine\[i\] = await publishLine\(deps, i, clips\);\n\t+announceClips\(report, i, byLine\[i\], who\);/);
	assert.match(worker, /perLine\[index\] = local;\n\t+announceVoices\(report, row\.result\?\.lineVoices\);\n\t+announceClips\(report, index, local,/);
	assert.match(worker, /return \{ lineIndex: i, lineClips, lineVoices: parts\.filter\(\(part\) => part\.kind === "voice"\) \};/);
	assert.match(worker, /voices: parts\.filter\(\(part\) => part\.kind === "voice"\),/);
	assert.match(worker, /\.\.\.\(parts\?\.length \? \{ parts: parts\.slice\(\) \} : \{\}\),/);
	// The controller does not drop a progress line that only gained a piece, and keeps the voices on the result.
	const controller = readFileSync("workers/ai-image-video/src/controller.mjs", "utf8");
	assert.match(controller, /\|\$\{Array\.isArray\(blob\.parts\) \? blob\.parts\.length : ""\}`;/);
	assert.match(worker, /\.\.\.\(Array\.isArray\(interview\.voices\) && interview\.voices\.length \? \{ voices: interview\.voices \} : \{\}\),/);
	// A child line's result carries its voices beside its clips, so the parent can announce them (c308488b: line 2 had clips and no audio).
	assert.match(controller, /lineClips: interview\.lineClips,\n[\s\S]{0,400}?\.\.\.\(Array\.isArray\(interview\.lineVoices\) && interview\.lineVoices\.length \? \{ lineVoices: interview\.lineVoices \} : \{\}\),/);
	// The job snapshot carries them and the dialog plays them under their lines, above the final video.
	assert.match(readFileSync("app/api/mcp/jobs/[jobId]/route.ts", "utf8"), /parts: Array\.isArray\(progress\?\.parts\) \? progress\.parts : null,/);
	const panel = readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8");
	assert.match(panel, /function GeneratedSoFar\(/);
	// Stills first, then each turn with its clips above its voice and an Add to scene button; the whole video's button below.
	assert.match(panel, /const stills = parts\.filter\(\(part\) => part\.kind === "still"\);/);
	assert.match(panel, /<p className="text-10px text-text-muted">\{t\(`still\.\$\{still\.part \?\? "plate"\}` as never\)\}<\/p>/);
	assert.match(panel, /<video src=\{clip\.url\} controls preload="metadata"[\s\S]*?<audio key=\{partKey\(voice\)\} src=\{voice\.url\} controls preload="none"/);
	assert.match(panel, /onClick=\{\(\) => onAddLine\(line\)\}[\s\S]*?\{t\("addToScene"\)\}\n/);
	assert.match(panel, /await ops\.editorAddMedia\(\{ kind: "video", src: clip\.url, start: at, duration \}\);\n\t+at \+= duration;/);
	assert.match(panel, /\{captionsUrl \? t\("addToSceneWithCaptions"\) : t\("addToScene"\)\}/);
	const copy = readFileSync("lib/i18n/messages/en/editorPanelsB.json", "utf8");
	assert.match(copy, /"addToScene": "Add to scene"/);
	assert.match(copy, /"addToSceneWithCaptions": "Add to scene with captions"/);
	assert.match(panel, /\{seenParts\.length \? <GeneratedSoFar parts=\{seenParts\} beats=\{beats\} addingLine=\{addingLine\} onAddLine=\{\(line\) => void addLineToTimeline\(line\)\} \/> : null\}\n\t+\{videoUrl \? \(/);
	// The drawn stills reach the pickers as they land, not only at the end.
	assert.match(panel, /const drawnStills = stillsFromParts\(seenParts, finishedResult\?\.stills \?\? null\);/);
	assert.match(panel, /drawn=\{drawnStills\.left\}/);
	assert.match(panel, /drawn=\{drawnStills\.right\}/);
	assert.match(panel, /drawn=\{drawnStills\.background\}/);
	assert.match(panel, /setSeenParts\(\(prev\) => mergeParts\(prev, incoming\)\);/);
});

test("the dialog shows each picked photo and the drawn stills beside their pickers", () => {
	const panel = readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8");
	// The chosen photo, or the still drawn for the last interview with a button that adopts it.
	assert.match(panel, /function StillPreview\(/);
	assert.match(panel, /const shown = url \|\| drawn \|\| "";/);
	assert.match(panel, /\{t\("useAsPhoto"\)\}/);
	assert.match(readFileSync("lib/i18n/messages/en/editorPanelsB.json", "utf8"), /"useAsPhoto": "Use as the photo"/);
	assert.match(panel, /url=\{side\.imageUrl\}\n\t+name=\{side\.imageName\}\n\t+drawn=\{drawn\}/);
	assert.match(panel, /drawn=\{drawnStills\.left\}/);
	assert.match(panel, /drawn=\{drawnStills\.right\}/);
	assert.match(panel, /url=\{backgroundUrl\}\n\t+name=\{backgroundName\}\n\t+drawn=\{drawnStills\.background\}/);
	assert.match(panel, /url=\{beat\.backgroundUrl\}\n\t+name=\{beat\.backgroundName\}/);
	// A finished interview fills the empty pickers with its drawn stills, once per job, never over a chosen photo.
	assert.match(panel, /const adoptedStillsFor = useRef<string \| null>\(null\);/);
	assert.match(panel, /if \(!jobId \|\| !jobDone \|\| adoptedStillsFor\.current === jobId\) return;/);
	assert.match(panel, /setLeft\(\(prev\) => \(prev\.imageUrl \? prev : \{ \.\.\.prev, imageUrl: drawnLeft, imageName: DRAWN_STILL_NAME \}\)\)/);
	assert.match(panel, /setRight\(\(prev\) => \(prev\.imageUrl \? prev : \{ \.\.\.prev, imageUrl: drawnRight, imageName: DRAWN_STILL_NAME \}\)\)/);
	assert.match(panel, /setBackgroundUrl\(\(prev\) => prev \|\| drawnBackground\);/);
	// The failed job's error is shown once: the status line goes with it.
	assert.match(panel, /\{jobId && !videoUrl && !progress\.job\?\.failed \? \(/);
});

test("the last frame of a chunk is read from the picture, not from the container's end", () => {
	// The settle trim's AAC runs up to 85 ms past the picture; a seek from the
	// end (-sseof -0.08) landed after the last picture frame and wrote nothing.
	assert.deepEqual(interviewLastFrameArgs("a.mp4", "last.png"), ["-y", "-sseof", "-0.500", "-i", "a.mp4", "-update", "1", "last.png"]);
	assert.deepEqual(interviewLastFrameArgs("a.mp4", "last.png", 0), ["-y", "-i", "a.mp4", "-update", "1", "last.png"]);
	assert.deepEqual(interviewLastFrameArgs("a.mp4", "last.png", 1.25), ["-y", "-sseof", "-1.250", "-i", "a.mp4", "-update", "1", "last.png"]);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	const studio = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	for (const source of [worker, studio]) {
		assert.doesNotMatch(source, /-sseof/);
	}
	// Both runners read the tail first and the whole clip when the tail gave nothing.
	assert.match(worker, /await runFfmpeg\(interviewLastFrameArgs\(videoPath, dest\), 60_000\);/);
	assert.match(worker, /await runFfmpeg\(interviewLastFrameArgs\(videoPath, dest, 0\), 120_000\);/);
	assert.match(studio, /await runTimed\("ffmpeg", interviewLastFrameArgs\(videoPath, dest\), 60_000\);/);
	assert.match(studio, /await runTimed\("ffmpeg", interviewLastFrameArgs\(videoPath, dest, 0\), 120_000\);/);
});

test("the join is pinned to one rate and the drifts are drawn at it; no frame interpolation (RIFE removed, D20)", () => {
	// Run15's join came out at 25 fps from 16 fps clips and a 24 fps opener, with every third frame doubled.
	assert.equal(INTERVIEW_FPS, 16);
	const plan = interviewJoinPlan([{ line: 0, kind: "speech", durationSec: 2 }, { line: 1, kind: "speech", durationSec: 2 }], 0);
	assert.match(interviewJoinFilter(plan), /concat=n=2:v=1:a=0,fps=16\[v\]/);
	// The saved result says what rate the join came out at (job16 lost it, 2026-11-05).
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /Number\(interview\.fps\) > 0 \? \{ fps: interview\.fps \}/);
	assert.doesNotMatch(worker, /rife|smoothed|Frame-Interpolation/i);
	assert.doesNotMatch(worker, /"-framerate",\s*"24"/);
	assert.match(worker, /async function stillDrift\(still, dest, durationSec, filter, fps = INTERVIEW_FPS\)/);
	assert.match(worker, /await joinClips\(items, plan, joined, INTERVIEW_FPS\);/);
	// Off every machine: no script, no installer, nothing in the pack; a box that had the node deletes it.
	for (const gone of ["workers/ai-image-video/scripts/rife-interpolate.py", "workers/ai-image-video/scripts/install-rife.sh"]) assert.ok(!existsSync(gone), gone);
	assert.doesNotMatch(readFileSync("lib/fleet/worker-runtime-pack.ts", "utf8"), /rife/);
	assert.doesNotMatch(readFileSync("workers/ai-image-video/src/runtime-pack.mjs", "utf8"), /rife/);
	assert.doesNotMatch(readFileSync(".github/workflows/build-ai-image-video.yml", "utf8"), /rife/);
	assert.doesNotMatch(readFileSync("workers/ai-image-video/scripts/install-comfy.sh", "utf8"), /rife/i);
	assert.match(readFileSync("workers/ai-image-video/src/comfy-install.mjs", "utf8"), /"custom_nodes", "ComfyUI-Frame-Interpolation"\);[\s\S]{0,120}rmSync\(node, \{ recursive: true, force: true \}\);[\s\S]*console\.log\("\[comfy-install\] already on disk"\);\n\t\tremoveRifeNode\(\);/);
});

test("the opener is the plate with both people, pulling out to the frame the first line starts from", () => {
	// Run15 opened on the empty place and the pair popped in on the cut to the first two-shot.
	const filter = interviewOpeningFilter(1.5, 1664, 960);
	// 1.5 s at 16 fps is 24 frames: the pull-out reaches the whole plate on the last one.
	assert.equal(filter, "zoompan=z='(1.1111+-0.1111*min((on-1)/23,1))':x='(iw-iw/zoom)*0.6':y='(ih-ih/zoom)*0.5':d=1:s=1664x960:fps=16,fade=t=in:st=0:d=0.3");
	assert.match(interviewOpeningFilter(1.5, 1664, 960, 32), /min\(\(on-1\)\/47,1\)/);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /const still = \(await sharpenedPlate\(tools\)\) \|\| tools\.plate;/);
	assert.match(worker, /interviewOpeningFilter\(durationSec, target\.width, target\.height, fps\), fps\)/);
	// The place cutaway still drifts on the empty place.
	assert.match(worker, /async function placeCutaway\(tools, i, c\) \{\n\tconst still = await sharpenedPlace\(tools\);/);
});

test("the single is drawn again in detail by the image editor and kept only when the face stays where the crop had it", () => {
	// Run15's single was a 0.84 window of the plate blown up 1.65x, softer than the two-shot beside it.
	const left = interviewSinglePrompt("left");
	assert.match(left, /^Picture 1 is a close shot of one person in a street interview\. Draw the same shot in full detail/);
	assert.match(left, /looking toward the right edge of the frame/);
	assert.match(interviewSinglePrompt("right"), /looking toward the left edge of the frame/);
	assert.match(left, /same face, hair, clothes, pose, expression and framing/);
	assert.doesNotMatch(left, /\bno\b|\bnot\b|\bnever\b|\bwithout\b/i);
	const frame = { width: 832, height: 480 };
	const face = { x: 240, y: 100, w: 120, h: 140 };
	assert.equal(interviewSingleMatches(face, { x: 250, y: 110, w: 126, h: 146 }, frame), true);
	assert.equal(interviewSingleMatches(face, { x: 250, y: 110, width: 126, height: 146 }, frame), true);
	// Moved by more than 12 percent of the frame, or drawn at another size, or lost.
	assert.equal(interviewSingleMatches(face, { x: 420, y: 100, w: 120, h: 140 }, frame), false);
	assert.equal(interviewSingleMatches(face, { x: 240, y: 200, w: 120, h: 140 }, frame), false);
	assert.equal(interviewSingleMatches(face, { x: 200, y: 60, w: 240, h: 280 }, frame), false);
	assert.equal(interviewSingleMatches(face, null, frame), false);
	assert.equal(interviewSingleMatches(null, face, frame), false);
	const worker = readFileSync("workers/ai-image-video/src/interview-job.mjs", "utf8");
	assert.match(worker, /async function detailedSingle\(tools, crop, who, i\)/);
	assert.match(worker, /prompt: interviewSinglePrompt\(who\)/);
	assert.equal((worker.match(/const \{ path: start, singleStill \} = await lineStart\(/g) || []).length, 2);
	assert.match(worker, /\(\{ path: start, singleStill \} = await lineStart\(tools, \{ i, who, shot, plate \}\)\);/);
	for (const source of [worker]) {
		assert.match(source, /if \(!interviewSingleMatches\(before, after, frame\)\)/);
		assert.match(source, /\.\.\.\(c === 0 && singleStill \? \{ singleStill \} : \{\}\),/);
	}
});

test("a saved interview's lines are added, inserted, removed or rewritten through keep, and only the rest render", async () => {
	const { interviewRedoArgs, parseKeep } = await import("../lib/interview/job");
	assert.equal(parseKeep(null), null);
	assert.equal(parseKeep([0, 1]), null);
	assert.deepEqual([...(parseKeep({ "0": 0, "2": 1, x: 3, "3": "y" }) ?? [])], [[0, 0], [2, 1]]);
	const clip = (line: number) => ({ url: `https://cdn/line-${line}.mp4`, kind: "speech", shot: "two", text: `line ${line}`, durationSec: 3, line });
	const row = {
		id: "job-1",
		tool: "editor_interview",
		status: "done",
		args: {
			leftPrompt: "a man",
			rightPrompt: "a woman",
			backgroundPrompt: "a street",
			leftVoice: "af_heart",
			rightVoice: "am_adam",
			aspectRatio: "16:9",
			width: 832,
			height: 480,
			__parallelBoxes: 2,
			beats: [
				{ who: "left", text: "one", start: "plate" },
				{ who: "right", text: "two", start: "plate" },
				{ who: "left", text: "three", start: "plate" },
			],
		},
		result: {
			stills: { left: "https://cdn/left.png", right: "https://cdn/right.png", background: "https://cdn/bg.png", plate: "https://cdn/plate.png" },
			openingUrl: "https://cdn/opening.mp4",
			lines: [
				{ index: 0, clips: [clip(0)] },
				{ index: 1, clips: [clip(1)] },
				{ index: 2, clips: [clip(2)] },
			],
		},
	};
	const load = async () => row;
	// A line inserted after the first: lines 1 and 3 of the new list keep
	// their clips at their new places, the new line 2 renders.
	const inserted = await interviewRedoArgs(
		{
			fromJobId: "job-1",
			keep: { 0: 0, 2: 1, 3: 2 },
			beats: [
				{ who: "left", text: "one", start: "plate" },
				{ who: "right", text: "a new answer", start: "plate" },
				{ who: "right", text: "two", start: "plate" },
				{ who: "left", text: "three", start: "plate" },
			],
		},
		load,
	);
	assert.deepEqual(inserted.lines, [2]);
	assert.deepEqual(
		(inserted.priorLines as { index: number; clips: { url: string; line: number }[] }[]).map((line) => [line.index, line.clips[0].url, line.clips[0].line]),
		[
			[0, "https://cdn/line-0.mp4", 0],
			[2, "https://cdn/line-1.mp4", 2],
			[3, "https://cdn/line-2.mp4", 3],
		],
	);
	assert.equal(inserted.beats.length, 4);
	assert.equal(inserted.plateUrl, "https://cdn/plate.png");
	assert.equal(inserted.openingUrl, "https://cdn/opening.mp4");
	assert.equal(inserted.leftImageUrl, "https://cdn/left.png");
	assert.equal("__parallelBoxes" in inserted, false);
	// The middle line removed and the last rewritten: one line renders.
	const edited = await interviewRedoArgs(
		{
			fromJobId: "job-1",
			keep: { 0: 0 },
			beats: [
				{ who: "left", text: "one", start: "plate" },
				{ who: "left", text: "three, said better", start: "plate" },
			],
		},
		load,
	);
	assert.deepEqual(edited.lines, [2]);
	assert.deepEqual((edited.priorLines as { index: number }[]).map((line) => line.index), [0]);
	// A line named in lines renders even when keep names it.
	const forced = await interviewRedoArgs({ fromJobId: "job-1", keep: { 0: 0, 1: 1, 2: 2 }, lines: [2], beats: row.args.beats }, load);
	assert.deepEqual(forced.lines, [2]);
	assert.deepEqual((forced.priorLines as { index: number }[]).map((line) => line.index), [0, 2]);
	// Everything kept is nothing to do; a kept line without clips cannot be kept.
	await assert.rejects(
		interviewRedoArgs({ fromJobId: "job-1", keep: { 0: 0, 1: 1, 2: 2 }, beats: row.args.beats }, load),
		/Every line is kept as it was/,
	);
	await assert.rejects(
		interviewRedoArgs({ fromJobId: "job-1", keep: { 0: 0, 1: 7 }, beats: row.args.beats.slice(0, 2) }, load),
		/Line 8 of the earlier interview has no clips to keep/,
	);
	// The old shape still holds the line count.
	await assert.rejects(
		interviewRedoArgs({ fromJobId: "job-1", lines: [1], beats: row.args.beats.slice(0, 2) }, load),
		/keeps 3 lines; pass the same number of beats[\s\S]*or keep to add and remove lines/,
	);
	// A saved interview stands in for the job it came from.
	const { interviewRowFromRecord, interviewRecordResult, interviewName } = await import("../lib/interview");
	const record = interviewRowFromRecord({ id: "rec-1", args: row.args, result: row.result });
	assert.equal(record.tool, "editor_interview");
	assert.equal(record.status, "done");
	const fromRecord = await interviewRedoArgs({ fromJobId: "rec-1", keep: { 0: 0, 1: 1 }, beats: [...row.args.beats, { who: "right", text: "four", start: "plate" }] }, async () => record);
	assert.deepEqual(fromRecord.lines, [3, 4]);
	// What a record keeps of a result: the stills, lines, voices, cuts and the urls, not the bytes.
	const kept = interviewRecordResult({ ...row.result, bytes: "x", url: "https://cdn/final.mp4", captionsUrl: "https://cdn/final.srt", durationSec: 12, voices: [], extra: 1 });
	assert.deepEqual(Object.keys(kept).sort(), ["captionsUrl", "durationSec", "lines", "openingUrl", "stills", "url", "voices"]);
	assert.equal(interviewName("  A   long\n name "), "A long name");
	assert.equal(interviewName(""), "Untitled interview");
	// The route takes fromInterviewId through the same redo, and the MCP tool knows keep.
	const route = readFileSync("app/api/ai-content/interview/route.ts", "utf8");
	assert.match(route, /const fromInterviewId = String\(body\.fromInterviewId \?\? ""\)\.trim\(\);/);
	assert.match(route, /interviewRowFromRecord\(await getInterviewRow\(getServiceSupabase\(\), userId, id\), fromVersion\)/);
	const tools = readSource("lib/mcp/tools/editor.ts");
	assert.match(tools, /keep: \{\n\t+type: "object",\n\t+additionalProperties: \{ type: "number" \},/);
	assert.ok(schemaHasTable("user_interviews"));
	for (const path of ["app/api/ai-content/interviews/route.ts", "app/api/ai-content/interviews/[id]/route.ts"]) {
		const source = readFileSync(path, "utf8");
		assert.match(source, /getCookieUserId\(\)/);
	}
	assert.match(readFileSync("app/api/ai-content/interviews/[id]/route.ts", "utf8"), /export async function (PATCH|DELETE)/);
});

test("an edited interview keeps the lines that were rendered as they are and renders the rest", async () => {
	const { interviewKeepMap, interviewSetupChanged } = await import("../lib/interview/edit");
	const a = { id: "a", who: "left", text: "one", start: "plate" };
	const b = { id: "b", who: "right", text: "two", start: "previous", shot: "close" };
	const c = { id: "c", who: "left", text: "three", start: "plate" };
	const baseline = [a, b, c];
	// Untouched: everything kept at its place.
	assert.deepEqual(interviewKeepMap(baseline, baseline), { 0: 0, 1: 1, 2: 2 });
	// New words, a new line, a line marked Redo: those render.
	assert.deepEqual(interviewKeepMap(baseline, [a, { ...b, text: "two, again" }, c]), { 0: 0, 2: 2 });
	assert.deepEqual(interviewKeepMap(baseline, [a, b, { id: "d", who: "right", text: "four", start: "plate" }, c]), { 0: 0, 1: 1, 3: 2 });
	assert.deepEqual(interviewKeepMap(baseline, baseline, { redo: ["b"] }), { 0: 0, 2: 2 });
	// Only lines with clips can be kept.
	assert.deepEqual(interviewKeepMap(baseline, baseline, { withClips: [0, 1] }), { 0: 0, 1: 1 });
	// The first line removed: the new first line renders (the opener pulls out to it), the rest keep.
	assert.deepEqual(interviewKeepMap(baseline, [b, c]), { 1: 2 });
	// Trailing spaces and the first line's start do not count as changes.
	assert.deepEqual(interviewKeepMap(baseline, [{ ...a, text: "one ", start: "previous" }, b, c]), { 0: 0, 1: 1, 2: 2 });
	// Motion, camera, start and a new background do.
	assert.deepEqual(interviewKeepMap(baseline, [a, { ...b, motion: "a bus passes" }, { ...c, start: "background", backgroundPrompt: "a park" }]), { 0: 0 });
	const side = { prompt: "a man", imageUrl: "", engine: "kokoro", voice: "af_heart", refAudioUrl: "" };
	const setup = { left: side, right: { ...side, voice: "am_adam" }, backgroundPrompt: "a street", backgroundUrl: "", frame: "16:9", opening: true, jcut: true };
	assert.equal(interviewSetupChanged(setup, { ...setup, backgroundPrompt: "a street " }), false);
	assert.equal(interviewSetupChanged(setup, { ...setup, left: { ...side, refAudioUrl: "https://cdn/x.wav" } }), false);
	assert.equal(interviewSetupChanged(setup, { ...setup, left: { ...side, imageUrl: "https://cdn/x.png" } }), true);
	assert.equal(interviewSetupChanged(setup, { ...setup, right: { ...side, voice: "am_adam", engine: "chatterbox" } }), true);
	assert.equal(interviewSetupChanged(setup, { ...setup, frame: "9:16" }), true);
	assert.equal(interviewSetupChanged(setup, { ...setup, opening: false }), true);
	// The dialog: Open and Save, the per-line Redo and inserts, and Render changes on the kept lines' source.
	const panel = readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8");
	assert.match(panel, /fetch\("\/api\/ai-content\/interviews", \{ credentials: "include" \}\)/);
	assert.match(panel, /method: target \? "PATCH" : "POST",/);
	// The saved form is the one that was rendered, so a reopened interview compares edits with the right lines.
	assert.match(panel, /\.\.\.\(withRun \? \{ jobId, setup: rendered \} : \{\}\),/);
	assert.match(panel, /\{ method: "DELETE", credentials: "include" \}/);
	assert.match(panel, /interviewKeepMap\(baseline\.beats, beats, \{ redo: redoIds, withClips: baseline\.lines \}\)/);
	assert.match(panel, /"jobId" in baseline\.source\n\t+\? \{ fromJobId: baseline\.source\.jobId \}\n\t+: \{ fromInterviewId: baseline\.source\.interviewId,/);
	assert.match(panel, /\{marked \? t\("keepIt"\) : t\("redo"\)\}/);
	assert.match(panel, /onClick=\{\(\) => insertAfter\(index, "right"\)\}/);
	assert.match(panel, /\{record \? t\("saveChanges"\) : t\("saveInterview"\)\}/);
	assert.match(panel, /\{t\("saveAsNew"\)\}/);
	assert.match(panel, /\{baseline \? t\("generateAgain"\) : t\("generate"\)\}/);
	const copy = readFileSync("lib/i18n/messages/en/editorPanelsB.json", "utf8");
	assert.match(copy, /"keepIt": "Keep it"/);
	assert.match(copy, /"redo": "Redo"/);
	assert.match(copy, /"saveChanges": "Save changes"/);
	assert.match(copy, /"saveInterview": "Save interview"/);
	assert.match(copy, /"saveAsNew": "Save as new"/);
	assert.match(copy, /"generateAgain": "Generate everything again"/);
	// An opened interview shows its saved voices, clips and video with no job running.
	assert.match(panel, /setSeenParts\(partsFromResult\(\(recordResult \?\? null\)/);
	assert.match(panel, /: \(record\?\.videoUrl \?\? null\);/);
	assert.match(panel, /\{seenParts\.length \? <GeneratedSoFar parts=\{seenParts\} beats=\{beats\} addingLine=/);
});

test("a saved interview keeps the runs it replaces as versions, and a version opens, restores, branches and renders from its own clips", async () => {
	const { interviewPushVersion, interviewRestorePatch, interviewVersion, interviewRowFromRecord, publicInterview, INTERVIEW_VERSIONS_MAX } = await import("../lib/interview");
	const run = (jobId: string, n: number) => ({
		jobId,
		savedAt: `2026-11-05T1${n}:00:00.000Z`,
		name: `cut ${n}`,
		setup: { beats: [{ id: "a", who: "left", text: `take ${n}` }] },
		args: { beats: [{ who: "left", text: `take ${n}` }] },
		result: { lines: [{ index: 0, clips: [{ url: `https://cdn/${jobId}.mp4` }] }], durationSec: n },
		videoUrl: `https://cdn/${jobId}-final.mp4`,
		captionsUrl: null,
	});
	const row = {
		id: "rec-1",
		user_id: "u",
		name: "cut 3",
		setup: run("job-3", 3).setup,
		args: run("job-3", 3).args,
		result: run("job-3", 3).result,
		video_url: "https://cdn/job-3-final.mp4",
		captions_url: "https://cdn/job-3.srt",
		last_job_id: "job-3",
		versions: [run("job-2", 2), run("job-1", 1)],
		job_status: "done",
		created_at: "2026-11-05T10:00:00.000Z",
		updated_at: "2026-11-05T13:00:00.000Z",
	};
	// A newer run pushes the current one on top, newest first, capped.
	const pushed = interviewPushVersion(row);
	assert.deepEqual(pushed.map((v) => v.jobId), ["job-3", "job-2", "job-1"]);
	assert.equal(pushed[0].savedAt, "2026-11-05T13:00:00.000Z");
	assert.equal(pushed[0].captionsUrl, "https://cdn/job-3.srt");
	assert.equal(interviewPushVersion({ ...row, versions: [run("job-3", 3), run("job-1", 1)] }).map((v) => v.jobId).join(","), "job-3,job-1");
	assert.equal(interviewPushVersion({ ...row, versions: Array.from({ length: 30 }, (_, i) => run(`old-${i}`, 1)) }).length, INTERVIEW_VERSIONS_MAX);
	assert.deepEqual(interviewPushVersion({ ...row, last_job_id: null }).map((v) => v.jobId), ["job-2", "job-1"]);
	// The list shows summaries; a version opens shaped like the record, from its own run.
	const summary = publicInterview(row);
	assert.deepEqual(summary.versions.map((v) => [v.jobId, v.lines, v.durationSec]), [["job-2", 1, 2], ["job-1", 1, 1]]);
	assert.equal(summary.version, null);
	const two = interviewVersion(row, "job-2");
	assert.equal(two.version, "job-2");
	assert.equal(two.lastJobId, "job-2");
	assert.equal(two.videoUrl, "https://cdn/job-2-final.mp4");
	assert.deepEqual(two.setup, run("job-2", 2).setup);
	assert.equal(two.versions.length, 2);
	assert.throws(() => interviewVersion(row, "job-9"), /That version of the interview was not found/);
	// A redo from a version starts from that version's args and clips.
	const firstClip = (version?: string) =>
		((interviewRowFromRecord(row, version).result as { lines: { clips: { url: string }[] }[] }).lines[0].clips[0].url);
	assert.equal(firstClip(), "https://cdn/job-3.mp4");
	assert.equal(firstClip("job-1"), "https://cdn/job-1.mp4");
	assert.equal(interviewRowFromRecord(row, "job-1").id, "rec-1@job-1");
	assert.throws(() => interviewRowFromRecord(row, "job-9"), /That version of the interview was not found/);
	// Restore: the version becomes current, the replaced run joins the list, the restored one leaves it.
	const restored = interviewRestorePatch(row, "job-1");
	assert.equal(restored.last_job_id, "job-1");
	assert.equal(restored.video_url, "https://cdn/job-1-final.mp4");
	assert.deepEqual((restored.versions as { jobId: string }[]).map((v) => v.jobId), ["job-3", "job-2"]);
	assert.throws(() => interviewRestorePatch(row, "job-9"), /That version of the interview was not found/);
	// The routes: a version by query, restore by PATCH, a copy by POST, a redo from a version.
	const one = readFileSync("app/api/ai-content/interviews/[id]/route.ts", "utf8");
	assert.match(one, /searchParams\.get\("version"\)/);
	assert.match(one, /version \? interviewVersion\(row, version\) : publicInterview\(row\)/);
	assert.match(one, /restore: body\.restore/);
	assert.match(readFileSync("app/api/ai-content/interviews/route.ts", "utf8"), /fromInterviewId,\n\t+version: typeof body\.version === "string" \? body\.version : null,/);
	assert.match(readFileSync("app/api/ai-content/interview/route.ts", "utf8"), /interviewRowFromRecord\(await getInterviewRow\(getServiceSupabase\(\), userId, id\), fromVersion\)/);
	assert.match(schemaColumn("user_interviews", "versions"), /^"versions" "jsonb" /);
	// The library: Save changes with a new run pushes the version; restore takes the patch.
	const lib = readFileSync("lib/interview/index.ts", "utf8");
	assert.match(lib, /patch\.versions = interviewPushVersion\(row\);/);
	assert.match(lib, /restore \? interviewRestorePatch\(row, restore\) : \{ updated_at/);
	// The dialog: the Versions picker, Restore, Save as new from a version, Render changes from it.
	const panel = readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8");
	assert.match(panel, /onChange=\{\(e\) => void openVersion\(record\.id, e\.target\.value \|\| null\)\}/);
	assert.match(panel, /\{t\("restoreVersion"\)\}/);
	assert.match(readFileSync("lib/i18n/messages/en/editorPanelsB.json", "utf8"), /"restoreVersion": "Restore this version"/);
	assert.match(panel, /body: JSON\.stringify\(\{ restore: record\.version \}\)/);
	assert.match(panel, /\{ fromInterviewId: record\.id, \.\.\.\(record\.version \? \{ version: record\.version \} : \{\}\) \}/);
	assert.match(panel, /\.\.\.\(baseline\.source\.version \? \{ fromVersion: baseline\.source\.version \} : \{\}\)/);
});

test("an interview is saved the moment its run starts, comes back to the run after a reload, and takes the result in when the job finishes", async () => {
	const { interviewPushVersion, publicInterview } = await import("../lib/interview");
	const row = {
		id: "rec-2",
		user_id: "u",
		name: "running one",
		setup: {},
		args: { beats: [] },
		result: {},
		video_url: null,
		captions_url: null,
		last_job_id: "job-9",
		versions: [{ jobId: "job-8", savedAt: "2026-11-05T10:00:00.000Z", name: "n", setup: {}, args: {}, result: {}, videoUrl: null, captionsUrl: null }],
		job_status: "running",
		created_at: "2026-11-05T10:00:00.000Z",
		updated_at: "2026-11-05T11:00:00.000Z",
	};
	// A run that never finished is not a version; the record says it is running.
	assert.deepEqual(interviewPushVersion(row).map((v) => v.jobId), ["job-8"]);
	assert.equal(publicInterview(row).jobStatus, "running");
	assert.equal(publicInterview({ ...row, job_status: null }).jobStatus, "done");
	const lib = readFileSync("lib/interview/index.ts", "utf8");
	// A job still drawing saves with no result; the same job saved again fills it in without a version push.
	assert.match(lib, /const done = row\.status === "done";\n\tconst result = done \? \(row\.result \?\? \{\}\) : \{\};/);
	assert.match(lib, /const sameJob = Boolean\(jobId\) && jobId === row\.last_job_id;/);
	assert.match(lib, /if \(jobId && !restore && \(!sameJob \|\| row\.job_status !== "done"\)\)/);
	assert.match(lib, /if \(!sameJob\) patch\.versions = interviewPushVersion\(row\);/);
	assert.equal(schemaColumn("user_interviews", "job_status"), `"job_status" "text" DEFAULT 'done'::"text" NOT NULL`);
	// The dialog: save on start, resume on open, finish into the record, reopen after a reload.
	const panel = readFileSync("packages/actioneditor-editor/editor/StreetInterviewPanel.tsx", "utf8");
	assert.match(panel, /setJobId\(json\.jobId\);\n\t+void autoSave\(json\.jobId\);/);
	assert.match(panel, /setJobId\(rendering\(next\) \? next\.lastJobId : null\);/);
	// A record still drawing is no baseline yet, and the line tags wait for the run (seen on c308488b: "new, will render" mid-run).
	assert.match(panel, /setup && lines\.length\n\t+\? \{ source: \{ interviewId: next\.id, version: next\.version \?\? null \}, beats: setup\.beats, setup, lines \}/);
	assert.match(panel, /\{baseline && !setupChanged && !busy \? \(/);
	assert.match(panel, /if \(!record \|\| record\.version \|\| record\.lastJobId !== jobId \|\| record\.jobStatus === "done"\) return;/);
	assert.match(panel, /const running = records\.find\(\(row\) => rendering\(row\)\);\n\t+if \(running\) openRecord\(running\);/);
	assert.match(panel, /\{rendering\(row\) \? t\("renderingSuffix"\) : row\.jobStatus === "error" \? t\("lastFailedSuffix"\) : ""\}/);
	assert.match(readFileSync("lib/i18n/messages/en/editorPanelsB.json", "utf8"), /"renderingSuffix": " \(rendering…\)"/);
});

test("the server's progress merge carries an interview's voices and clips and keeps them across a report without any", async () => {
	// Job a088ab7a (2026-11-05): the worker sent parts with every report and the merge dropped them, so the dialog never showed a piece before the join.
	const { mergeWorkerJobProgress } = await import("../lib/mcp/job-progress");
	const voice = { kind: "voice" as const, line: 0, chunk: 0, who: "left", text: "hi", url: "https://cdn/v.wav" };
	const withParts = mergeWorkerJobProgress({ progress: 10 }, { progress: 20, message: "Line 1", parts: [voice, { kind: "clip", line: 0 } as never] });
	assert.deepEqual(withParts.parts, [voice]);
	const comfyLine = mergeWorkerJobProgress(withParts, { progress: 30, message: "Sampling", source: "comfy" });
	assert.deepEqual(comfyLine.parts, [voice]);
	assert.equal(comfyLine.message, "Sampling");
	const clip = { kind: "clip" as const, line: 0, chunk: 0, url: "https://cdn/c.mp4" };
	assert.deepEqual(mergeWorkerJobProgress(comfyLine, { progress: 40, parts: [voice, clip] }).parts, [voice, clip]);
	assert.equal("parts" in mergeWorkerJobProgress({}, { progress: 5 }), false);
});
