/**
 * T2V / I2V hop source: expand uses last frame, not the first still.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn, schemaTable } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
import {
	findReusableTake,
	takeDedupeKey,
} from "../lib/ai-content/generations";
import {
	assembleBlockedReason,
	assembleTimelineClips,
	currentSegments,
	expandHopSource,
	hopGenerateOp,
	expandSegmentSortOrder,
	hopNeighbors,
	isHttpStillUrl,
	latestDoneClip,
	neighborStillUrls,
	hopMotionKind,
	hopMotionBlocker,
	requestedHopStill,
	resolveFirstHopStill,
	resolveHopFrames,
	resolveRegenEndFrame,
	requestedStartForHop,
	sceneContinuesFromPrev,
	scenesToQueue,
	hopDraftBlocker,
	runningGenerationJob,
	sceneNeedsStill,
	sceneStillSlot,
	stillSlotCleared,
} from "../lib/ai-content/chain";

const AI_CONTENT_SECTION =
	"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx";

test("hop stills: start-only and start+end are I2V; both empty is T2V; end-only is blocked", () => {
	assert.equal(hopMotionKind({}), "t2v");
	assert.equal(hopMotionKind({ startUrl: "", endUrl: "" }), "t2v");
	assert.equal(
		hopMotionKind({ startUrl: "https://cdn.example/a.jpg" }),
		"i2v",
	);
	assert.equal(
		hopMotionKind({
			startUrl: "https://cdn.example/a.jpg",
			endUrl: "https://cdn.example/b.jpg",
		}),
		"i2v",
	);
	assert.equal(
		hopMotionKind({ endUrl: "https://cdn.example/b.jpg" }),
		"end-only",
	);
	assert.match(
		hopMotionBlocker("end-only") ?? "",
		/start image/,
	);
	assert.equal(hopMotionBlocker("t2v"), null);
	assert.equal(requestedHopStill(undefined, undefined), undefined);
	assert.equal(requestedHopStill(""), "");
	assert.equal(
		requestedHopStill("", "https://cdn.example/a.jpg"),
		"https://cdn.example/a.jpg",
	);
	const cleared = resolveHopFrames({
		customStart: "",
		customEnd: "",
		previousLastFrame: "https://cdn.example/prev.jpg",
		nextStartFrame: "https://cdn.example/next.jpg",
		previousOutputUrl: "https://cdn.example/prev.mp4",
	});
	assert.equal(cleared.image, undefined);
	assert.equal(cleared.endImage, undefined);
	assert.equal(cleared.startFrameUrl, "");
	assert.equal(cleared.endFrameUrl, "");
	assert.equal(cleared.continueFrom, undefined);
	assert.equal(
		hopMotionKind({ startUrl: cleared.image, endUrl: cleared.endImage }),
		"t2v",
	);
	const endOnly = resolveHopFrames({
		customStart: "",
		customEnd: "https://cdn.example/end.jpg",
		previousLastFrame: "https://cdn.example/prev.jpg",
	});
	assert.equal(endOnly.image, undefined);
	assert.equal(endOnly.endImage, "https://cdn.example/end.jpg");
	assert.equal(
		hopMotionKind({ startUrl: endOnly.image, endUrl: endOnly.endImage }),
		"end-only",
	);
});

test("T2V and continueFrom hops do not require a still up front", () => {
	assert.equal(sceneNeedsStill({ backend: "t2v" }), false);
	assert.equal(
		sceneNeedsStill({
			backend: "auto",
			continueFrom: "https://cdn.example/clip-1.mp4",
		}),
		false,
	);
	assert.equal(sceneNeedsStill({ backend: "auto" }), true);
	assert.equal(
		sceneNeedsStill({
			backend: "auto",
			image: "https://cdn.example/still.jpg",
		}),
		false,
	);
});

test("expand hop prefers the stored still over the composited clip", () => {
	// continueFrom makes the worker re-extract a frame from the composited take
	// and overwrite `image` with it, so the overlaid mouth would feed the next
	// hop. With a stored still in hand, chain from that and drop continueFrom.
	const hop = expandHopSource({
		output_url: "https://cdn.example/clip-1.mp4",
		last_frame_url: "https://cdn.example/clip-1-end.jpg",
	});
	assert.equal(hop.continueFrom, undefined);
	assert.equal(hop.image, "https://cdn.example/clip-1-end.jpg");
	const videoOnly = expandHopSource({
		output_url: "https://cdn.example/clip-1.mp4",
		last_frame_url: null,
	});
	assert.equal(videoOnly.continueFrom, "https://cdn.example/clip-1.mp4");
	assert.equal(videoOnly.image, undefined);
	assert.equal(expandSegmentSortOrder(0), 1);
	assert.equal(expandSegmentSortOrder(0, 2), 2);
	assert.equal(expandSegmentSortOrder(1, 1), 2);
	assert.equal(expandSegmentSortOrder(2, 1, [0, 2]), 1);
	assert.equal(expandSegmentSortOrder(0, 1, [0]), 1);
	assert.equal(isHttpStillUrl("https://cdn.example/clip-1.mp4"), false);
	const key = takeDedupeKey({
		script: "Hello.",
		start_frame_url: "https://cdn.example/a.jpg",
		motion_prompt: "walk",
	});
	assert.equal(
		takeDedupeKey({
			script: " Hello. ",
			start_frame_url: "https://cdn.example/a.jpg",
			motion_prompt: "walk",
		}),
		key,
	);
	const reused = findReusableTake(
		[
			{
				status: "done",
				output_url: "https://cdn.example/old.mp4",
				script: "Hello.",
				start_frame_url: "https://cdn.example/a.jpg",
				motion_prompt: "walk",
				sort_order: 0,
				version: 1,
			},
		],
		{
			script: "Hello.",
			startFrameUrl: "https://cdn.example/a.jpg",
			motionPrompt: "walk",
		},
	);
	assert.equal(reused?.output_url, "https://cdn.example/old.mp4");
	assert.equal(
		findReusableTake(
			[
				{
					status: "running",
					output_url: null,
					script: "Hello.",
					start_frame_url: "https://cdn.example/a.jpg",
					motion_prompt: "walk",
					sort_order: 0,
					version: 1,
				},
			],
			{
				script: "Hello.",
				startFrameUrl: "https://cdn.example/a.jpg",
				motionPrompt: "walk",
			},
		),
		null,
	);
	assert.throws(
		() => expandHopSource({ output_url: null, last_frame_url: null }),
		/Wait for the previous clip/,
	);
	assert.equal(hopGenerateOp({ outputUrl: null, status: "failed" }), "regenerate");
	assert.equal(hopGenerateOp({ outputUrl: null, status: "running" }), "regenerate");
	assert.equal(hopGenerateOp({ outputUrl: null, status: "done" }), "expand");
	assert.equal(
		hopGenerateOp({ outputUrl: "https://cdn.example/a.mp4" }),
		"regenerate",
	);
});

test("latest done clip is the highest sort_order with a url", () => {
	const last = latestDoneClip([
		{ sort_order: 0, output_url: "https://cdn.example/a.mp4" },
		{ sort_order: 1, output_url: "https://cdn.example/b.mp4" },
		{ sort_order: 2, output_url: null },
	]);
	assert.equal(last?.output_url, "https://cdn.example/b.mp4");
});

test("interior hop uses previous last frame and next start", () => {
	const { previous, next } = hopNeighbors(
		[
			{ sort_order: 0, last_frame_url: "https://cdn.example/a-end.jpg" },
			{ sort_order: 2, start_frame_url: "https://cdn.example/c-start.jpg" },
		],
		1,
	);
	assert.equal(previous?.last_frame_url, "https://cdn.example/a-end.jpg");
	assert.equal(next?.start_frame_url, "https://cdn.example/c-start.jpg");
	const stills = neighborStillUrls({
		previous: {
			lastFrameUrl: "https://cdn.example/a-end.jpg",
			startFrameUrl: "https://cdn.example/a-start.jpg",
		},
		next: { startFrameUrl: "https://cdn.example/c-start.jpg" },
	});
	assert.equal(stills.startFrameUrl, "https://cdn.example/a-end.jpg");
	assert.equal(stills.endFrameUrl, "https://cdn.example/c-start.jpg");
});

test("custom start/end frames win over adjacent hops", () => {
	const frames = resolveHopFrames({
		customStart: "https://cdn.example/custom-start.jpg",
		customEnd: "https://cdn.example/custom-end.jpg",
		previousOutputUrl: "https://cdn.example/prev.mp4",
		previousLastFrame: "https://cdn.example/prev-end.jpg",
		nextStartFrame: "https://cdn.example/next-start.jpg",
	});
	assert.equal(frames.image, "https://cdn.example/custom-start.jpg");
	assert.equal(frames.endImage, "https://cdn.example/custom-end.jpg");
	// A still is in hand, so continueFrom would only let the worker replace it
	// with a frame re-extracted from the composited clip.
	assert.equal(frames.continueFrom, undefined);
	const defaults = resolveHopFrames({
		previousOutputUrl: "https://cdn.example/prev.mp4",
		previousLastFrame: "https://cdn.example/prev-end.jpg",
		nextStartFrame: "https://cdn.example/next-start.jpg",
	});
	assert.equal(defaults.image, "https://cdn.example/prev-end.jpg");
	assert.equal(defaults.endImage, "https://cdn.example/next-start.jpg");
	assert.equal(defaults.continueFrom, undefined);
	// With no still anywhere, continueFrom is still the fallback anchor.
	const noStill = resolveHopFrames({
		previousOutputUrl: "https://cdn.example/prev.mp4",
	});
	assert.equal(noStill.image, undefined);
	assert.equal(noStill.continueFrom, "https://cdn.example/prev.mp4");
});

test("the chain anchor comes off the Wan plate at the trim point", () => {
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	// Untrimmed plate: seeking to its end would start the next hop past the cut.
	assert.match(jobs, /const anchorSource = wanPlateBytes \|\| videoBytes;/);
	assert.match(jobs, /plateCutSec = cut;/);
	assert.match(jobs, /at: Math\.max\(0, plateCutSec - 0\.05\)/);
});

test("a cleared still slot stays cleared instead of being re-inferred", () => {
	assert.equal(
		sceneStillSlot("https://cdn.example/a.jpg"),
		"https://cdn.example/a.jpg",
	);
	assert.equal(sceneStillSlot(""), null);
	assert.equal(sceneStillSlot(null), null);
	assert.equal(sceneStillSlot("", true), "");
	assert.equal(sceneStillSlot("https://cdn.example/a.jpg", true), "");
	assert.equal(stillSlotCleared(null), false);
	assert.equal(stillSlotCleared(""), true);
	assert.equal(stillSlotCleared(null, true), true);
	assert.equal(stillSlotCleared("https://cdn.example/a.jpg", true), false);
	assert.equal(
		resolveRegenEndFrame({
			requested: "",
			live: "https://cdn.example/live-end.jpg",
			stored: "https://cdn.example/old-end.jpg",
		}),
		"",
	);
	assert.equal(
		resolveRegenEndFrame({
			live: "",
			stored: "https://cdn.example/old-end.jpg",
		}),
		"",
	);
	assert.equal(
		resolveRegenEndFrame({
			stored: "",
		}),
		"",
	);
	assert.equal(
		resolveRegenEndFrame({
			stored: "https://cdn.example/old-end.jpg",
		}),
		"https://cdn.example/old-end.jpg",
	);
	assert.equal(
		sceneContinuesFromPrev({ sortOrder: 1, startFrameUrl: "" }),
		true,
	);
	assert.equal(
		sceneContinuesFromPrev({
			sortOrder: 1,
			startFrameUrl: "",
			clearedStart: true,
		}),
		false,
	);
	assert.equal(
		sceneContinuesFromPrev({
			sortOrder: 1,
			startFrameUrl: "https://cdn.example/new-cam.jpg",
		}),
		false,
	);
	assert.equal(sceneContinuesFromPrev({ sortOrder: 0 }), false);
	assert.equal(
		requestedStartForHop({ sortOrder: 1, startFrameUrl: "" }),
		undefined,
	);
	assert.equal(
		requestedStartForHop({
			sortOrder: 1,
			startFrameUrl: "",
			clearedStart: true,
		}),
		"",
	);
	// Hop 0 with an empty slot is text-to-video, and "" is what says so.
	assert.equal(requestedStartForHop({ sortOrder: 0, startFrameUrl: "" }), "");
	assert.equal(
		requestedStartForHop(
			{ sortOrder: 1, startFrameUrl: "" },
			"https://cdn.example/prev-last.jpg",
		),
		"https://cdn.example/prev-last.jpg",
	);
	assert.equal(
		requestedStartForHop({
			sortOrder: 2,
			startFrameUrl: "https://cdn.example/new-cam.jpg",
		}),
		"https://cdn.example/new-cam.jpg",
	);
	assert.equal(
		hopDraftBlocker({
			endUrl: "https://cdn.example/next.jpg",
			continuesFromPrev: true,
		}),
		null,
	);
	assert.match(
		hopDraftBlocker({
			endUrl: "https://cdn.example/next.jpg",
			continuesFromPrev: false,
		}) ?? "",
		/start image/,
	);
	assert.deepEqual(
		scenesToQueue(
			[
				{ sortOrder: 0, motionPrompt: "walk", outputUrl: null },
				{ sortOrder: 1, motionPrompt: "turn", outputUrl: null },
				{ sortOrder: 2, motionPrompt: "sit", outputUrl: "https://cdn.example/2.mp4" },
			],
			2,
		).map((s) => s.sortOrder),
		[0, 1],
	);
	// "" reaches the row, so mapSceneRow stops falling back to the take's frame.
	assert.match(read("lib/storyline/index.ts"), /start_frame_url: s\.startFrameUrl \?\? null/);
	assert.match(read("lib/storyline/index.ts"), /end_frame_url: s\.endFrameUrl \?\? null/);
	// The refetch of a finished hop must not paint the cleared slot back in.
	assert.match(read(AI_CONTENT_SECTION), /clearedEnd: stillSlotCleared/);
	assert.match(
		read(AI_CONTENT_SECTION),
		/existing\?\.clearedEnd\s*\n?\s*\?\s*""/,
	);
	assert.match(
		read(AI_CONTENT_SECTION),
		/sceneStillSlot\(card\.endFrameUrl, card\.clearedEnd\)/,
	);
	assert.match(read(AI_CONTENT_SECTION), /t\("scene\.continueFromLast"\)/);
	assert.match(read(AI_CONTENT_SECTION), /t\("footer\.generateRemaining"/);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"continueFromLast": "Continue from last scene/);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"generateRemaining": "Generate remaining scenes/);
	assert.match(read(AI_CONTENT_SECTION), /scenesToQueue/);
	assert.doesNotMatch(read(AI_CONTENT_SECTION), /Generate the previous scene first/);
	assert.match(
		read("packages/actioneditor-editor/services/ai-scene-generate.ts"),
		/for \(let i = 0; i < index; i\+\+\)/,
	);
});

test("expanding a generation whose hops were all deleted starts at hop 0", () => {
	const run = read("lib/ai-content/run.ts");
	assert.doesNotMatch(run, /No segments to expand from/);
	assert.match(run, /continueFromSegmentId: prev\?\.id \?\? null/);
	assert.match(run, /prevReady && prev\s*\n?\s*\?\s*expandHopSource\(prev\)\s*\n?\s*:\s*\{\}/);
	assert.match(run, /waitingOnPrev/);
	assert.match(run, /status: "queued"/);
	assert.match(run, /findReusableTake/);
	assert.match(run, /dispatchPendingAiContentAfterHop/);
	assert.match(run, /occupant && !occupant.output_url/);
	assert.match(run, /regenerateAiContentSegment/);
	assert.match(read(AI_CONTENT_SECTION), /hopGenerateOp\(nextCard\)/);
	// Deleting a card with no take of its own still closes the gap for later hops.
	assert.doesNotMatch(run, /throw new Error\("Scene not found"\)/);
	assert.match(read(AI_CONTENT_SECTION), /if \(!generationId\) \{/);
});

test("a supplied start still is I2V even when the avatar plan is T2V", () => {
	const fromScene = resolveFirstHopStill({
		startFrameUrl: "https://cdn.example/start.jpg",
		planMode: "t2v",
	});
	assert.equal(fromScene.backend, "i2v");
	assert.equal(fromScene.image, "https://cdn.example/start.jpg");

	const noAvatars = resolveFirstHopStill({
		startImageUrl: "https://cdn.example/still.jpg",
		planMode: "t2v",
	});
	assert.equal(noAvatars.backend, "i2v");
	assert.equal(noAvatars.image, "https://cdn.example/still.jpg");

	const sceneWinsOverAvatar = resolveFirstHopStill({
		startFrameUrl: "https://cdn.example/scene.jpg",
		startImageUrl: "https://cdn.example/avatar.jpg",
		planStill: "https://cdn.example/avatar.jpg",
		planMode: "i2v",
	});
	assert.equal(sceneWinsOverAvatar.image, "https://cdn.example/scene.jpg");

	const collageKeepsCompose = resolveFirstHopStill({
		startFrameUrl: "https://cdn.example/avatar.jpg",
		startImageUrl: "https://cdn.example/collage.jpg",
		planStill: "https://cdn.example/avatar.jpg",
		planMode: "collage",
	});
	assert.equal(collageKeepsCompose.image, "https://cdn.example/collage.jpg");

	const cleared = resolveFirstHopStill({
		startFrameUrl: "",
		planStill: "https://cdn.example/avatar.jpg",
		planMode: "i2v",
	});
	assert.equal(cleared.backend, "t2v");
	assert.equal(cleared.image, null);

	const fallbackAvatar = resolveFirstHopStill({
		planStill: "https://cdn.example/avatar.jpg",
		planMode: "i2v",
	});
	assert.equal(fallbackAvatar.backend, "i2v");
	assert.equal(fallbackAvatar.image, "https://cdn.example/avatar.jpg");
});

test("runningGenerationJob reattaches the in-progress hop", () => {
	assert.equal(
		runningGenerationJob([
			{ status: "done", jobId: "old", sortOrder: 0, sceneId: "a" },
			{ status: "running", job_id: "live", sort_order: 1, storyline_scene_id: "b" },
		])?.jobId,
		"live",
	);
	assert.equal(
		runningGenerationJob([
			{ status: "running", jobId: "live", sortOrder: 1, sceneId: "b" },
		])?.sceneId,
		"b",
	);
	assert.equal(runningGenerationJob([{ status: "running", sortOrder: 0 }]), null);
	assert.equal(runningGenerationJob([{ status: "done", jobId: "x" }]), null);
});

test("currentSegments keeps the newest version of each hop", () => {
	const latest = currentSegments([
		{ sort_order: 0, version: 1, output_url: "https://cdn.example/old.mp4" },
		{ sort_order: 0, version: 2, output_url: "https://cdn.example/new.mp4" },
		{ sort_order: 1, version: 1, output_url: "https://cdn.example/b.mp4" },
	]);
	assert.equal(latest.length, 2);
	assert.equal(latest[0].output_url, "https://cdn.example/new.mp4");
});

test("assemble lays hops end to end and waits for running hops", () => {
	assert.match(
		assembleBlockedReason([{ status: "running", output_url: null }]) ?? "",
		/every hop/,
	);
	// A finished URL is enough — Wan writes the MP4 before the row leaves
	// `running`. A one-scene storyline only has that row, so blocking here
	// made Place look like a dead button after a single T2V.
	assert.equal(
		assembleBlockedReason([
			{ status: "running", output_url: "https://cdn.example/t2v.mp4" },
		]),
		null,
	);
	assert.equal(
		assembleBlockedReason([
			{ status: "done", output_url: "https://cdn.example/a.mp4" },
			{ status: "running", output_url: null },
		]),
		null,
	);
	const clips = assembleTimelineClips([
		{
			sort_order: 1,
			status: "done",
			output_url: "https://cdn.example/b.mp4",
			duration_sec: 4,
		},
		{
			sort_order: 0,
			status: "done",
			output_url: "https://cdn.example/a.mp4",
			duration_sec: 5,
		},
	]);
	assert.equal(clips.length, 2);
	assert.equal(clips[0].url, "https://cdn.example/a.mp4");
	assert.equal(clips[0].startSec, 0);
	assert.equal(clips[1].startSec, 5);
	assert.equal(clips[1].durationSec, 4);
});

test("deleting a scene stays available while a different scene is generating", () => {
	const modal = read(
		"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx",
	);
	assert.match(
		modal,
		/disabled=\{busy \|\| scenes\.length <= 1 \|\| thisRunning\}/,
	);
	assert.match(modal, /t\("scene\.waitBeforeDelete"\)/);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"waitBeforeDelete": "Wait for this scene to finish before deleting it"/);
	assert.doesNotMatch(
		modal,
		/disabled=\{busy \|\| hopBusy \|\| scenes\.length <= 1\}/,
	);
});

test("Place on a one-scene storyline is not gated on hopBusy or running+url", () => {
	const modal = read(
		"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx",
	);
	const canAssemble = modal.slice(modal.indexOf("const canAssemble"));
	assert.doesNotMatch(
		canAssemble.slice(0, 280),
		/!hopBusy/,
		"a finished single take must be placeable after the job row is done",
	);
	assert.match(modal, /toast\.success\(/);
	assert.match(modal, /toast\.error\(\s*t\("toast\.couldNotPlace"\)/);
	assert.match(modal, /t\("scene\.place"\)/);
	assert.match(modal, /t\("footer\.placeAll"\)/);
	const en = read("lib/i18n/messages/en/generate.json");
	assert.match(en, /"couldNotPlace": "Could not place on timeline"/);
	assert.match(en, /"place": "Place scene on timeline"/);
	assert.match(en, /"placeAll": "Place All Scenes on Timeline"/);
	assert.match(modal, /placeOnTimeline\(card\.key\)/);
});

test("hops stay separate; assemble is editor not Comfy", async () => {
	assert.match(read("lib/ai-content/run.ts"), /joined_clip_id: null/);
	assert.match(read("lib/ai-content/run.ts"), /merge: "editor"/);
	assert.doesNotMatch(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/One joined video/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/t\("footer\.addScene"\)/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/t\("scene\.narration"\)/,
	);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"addScene": "Add scene"/);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"narration": "Narration \(optional\)"/);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/generateHopLines/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/sceneCardIsRunning/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/runningGenerationJob/,
	);
	assert.match(read("lib/storyline/index.ts"), /jobId: typeof segment\?\.job_id/);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/hopStartStill/,
	);
	assert.match(read("lib/ai-content/run.ts"), /expandSegmentSortOrder/);
	assert.match(read("lib/ai-content/run.ts"), /hopNeighbors/);
	assert.match(read("lib/ai-content/run.ts"), /shiftSegmentsFrom/);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/neighborStillUrls/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/t\("scene\.insertBetween"/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/t\("scene\.startImage"\)/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/t\("scene\.endImage"\)/,
	);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"insertBetween": "Insert scene between/);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"startImage": "Start image"/);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"endImage": "End image"/);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/cardHopStills/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/HopStillSlot/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/clearedStart/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/preloadedStartRef/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/hopMotionKind/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/LibraryFileAttachButtons/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/sourceFiles/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/GenerateVideoPanel.tsx"),
		/<PipelineAiContentSection[\s\S]*sourceFiles=\{sourceFiles\}/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/EditorInterface.tsx"),
		/setSourceFiles\(activePipelineSourceHints\)/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/t\("scene\.textToVideo"\)/,
	);
	assert.match(read("lib/i18n/messages/en/generate.json"), /"textToVideo": "[^"]*text-to-video/);
	assert.match(
		read("app/api/ai-content/generate/route.ts"),
		/startFrameUrl:/,
	);
	assert.match(read("lib/ai-content/run.ts"), /END_ONLY_STILL_MESSAGE/);
	assert.match(read("lib/ai-content/run.ts"), /requestedHopStill/);
	assert.match(read("lib/ai-content/run.ts"), /resolveRegenEndFrame/);
	assert.match(read("lib/ai-content/run.ts"), /writeSceneFrameSlots/);
	assert.doesNotMatch(
		read("lib/ai-content/run.ts"),
		/regenT2v \? null : frames\.endFrameUrl/,
	);
	assert.match(
		read("packages/actioneditor-editor/services/ai-scene-generate.ts"),
		/endFrameUrl: segment\.endFrameUrl\?\.trim\(\) \?\? ""/,
	);
	assert.match(read("lib/mcp/types.ts"), /export function optFieldString/);
	assert.match(
		read("lib/mcp/persist-generated.ts"),
		/nextScene\.start_frame_url === ""/,
	);
	const { optFieldString, optString } = await import("../lib/mcp/types");
	assert.equal(optString({ script: "" }, "script"), undefined);
	assert.equal(optFieldString({ script: "" }, "script"), "");
	assert.equal(optFieldString({ endFrameUrl: "" }, "endFrameUrl"), "");
	assert.equal(optFieldString({ endFrameUrl: "  " }, "endFrameUrl"), "");
	assert.equal(optFieldString({}, "endFrameUrl"), undefined);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/s\.startFrameUrl \?\? existing\?\.startFrameUrl/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/liveSceneDraftFields/,
	);
	assert.doesNotMatch(
		read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx"),
		/existing\?\.motionPrompt \|\|/,
	);
	assert.match(read("lib/ai-content/run.ts"), /resolveFirstHopStill/);
	assert.match(
		read("lib/ai-content/run.ts"),
		/hop0Still \|\| opts\.startFrameUrl \|\| hop\.start_frame_url/,
	);
	assert.doesNotMatch(
		read("lib/ai-content/run.ts"),
		/plan\.mode === "t2v" \? "t2v"/,
	);
	assert.match(read("lib/ai-content/run.ts"), /speechStartSec/);
	assert.match(
		read("lib/ai-content/run.ts"),
		/Add a motion prompt for this scene\./,
	);
	assert.doesNotMatch(
		read("lib/ai-content/run.ts"),
		/opts\.motionPrompt \|\| hop\.motion_prompt/,
	);
	assert.match(
		read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
		/avatar_assemble_in_editor/,
	);
	// A take keeps its end frame and its lines, and may wait on the hop before it.
	assert.equal(schemaColumn("avatar_generation_segments", "end_frame_url"), '"end_frame_url" "text"');
	assert.equal(schemaColumn("avatar_generation_segments", "lines"), '"lines" "jsonb"');
	assert.match(
		schemaTable("avatar_generation_segments"),
		/CONSTRAINT "avatar_generation_segments_status_check" CHECK \(\("status" = ANY \(ARRAY\[[^\]]*'pending'::"text"/,
	);
});

test("Generate Video draft length and narration are not restored from a take", () => {
	const section = read("packages/actioneditor-editor/editor/PipelineAiContentSection.tsx");
	assert.match(section, /liveSceneDraftFields/);
	assert.match(section, /sceneDraftsDiffer/);
	assert.doesNotMatch(section, /s\.duration_sec \?\? existing/);
	assert.doesNotMatch(
		read("lib/ai-content/run.ts"),
		/speech\.script \?\? hop\.script/,
	);
	assert.doesNotMatch(
		read("packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx"),
		/script: e\.target\.value \|\| undefined/,
	);
});

test("a queued hop dispatches the edited scene, not the snapshot it was queued with", async () => {
	const { resolveQueuedHopScene } = await import("../lib/ai-content/chain");
	const snapshot = {
		motion_prompt: "walks left to right",
		script: "the old line",
		lines: [{ script: "the old line", startSec: 0, voiceId: "af_heart" }],
		duration_sec: 5,
		start_frame_url: "https://cdn.example/old.jpg",
	};

	// Nothing live: the snapshot is all we have.
	assert.deepEqual(resolveQueuedHopScene(snapshot, null), {
		motionPrompt: "walks left to right",
		lines: snapshot.lines,
		durationSec: 5,
		startFrameUrl: "https://cdn.example/old.jpg",
	});

	// Edited while an earlier hop rendered: every live field wins.
	const edited = resolveQueuedHopScene(snapshot, {
		motion_prompt: "turns to face the camera",
		lines: [{ script: "the new line", startSec: 0, voiceId: "af_bella" }],
		duration_sec: 8,
		start_frame_url: "https://cdn.example/new.jpg",
	});
	assert.equal(edited.motionPrompt, "turns to face the camera");
	assert.equal(edited.durationSec, 8);
	assert.equal(edited.startFrameUrl, "https://cdn.example/new.jpg");
	assert.deepEqual(edited.lines, [
		{ script: "the new line", startSec: 0, voiceId: "af_bella" },
	]);

	// A cleared field is an edit too. "" must outrank the snapshot, or clearing
	// a motion prompt or a start still silently reverts on dispatch.
	const cleared = resolveQueuedHopScene(snapshot, {
		motion_prompt: "",
		start_frame_url: "",
	});
	assert.equal(cleared.motionPrompt, "");
	assert.equal(cleared.startFrameUrl, "");
	// …while a live row that simply says nothing leaves the snapshot alone.
	assert.equal(cleared.durationSec, 5);
	assert.deepEqual(cleared.lines, snapshot.lines);
});

test("queued hops carry the scene's own voice instead of resolving a default", () => {
	const run = read("lib/ai-content/run.ts");
	const fn = run.slice(run.indexOf("export async function dispatchPendingAiContentAfterHop"));
	const body = fn.slice(0, fn.indexOf("export async function deleteAiContentScene"));
	assert.match(body, /liveSceneForHop/);
	assert.match(body, /resolveQueuedHopScene/);
	// The empty options object is the bug: it sends resolveTalkingVoice all the
	// way to newestOwnedCloneVoiceId, so an explicit stock voice on a queued
	// scene comes back as the user's most recent clone.
	assert.doesNotMatch(body, /withTalkingVoice\(\s*supabase,\s*opts\.userId,\s*\{\},/);
	assert.match(body, /voiceId: lines\[0\]\?\.voiceId/);
	assert.match(body, /speakerAvatarId/);
	assert.match(body, /talkingStyle/);
	assert.match(body, /durationSec: merged\.durationSec/);
});
