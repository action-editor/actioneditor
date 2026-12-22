/**
 * Local is a mode of an AI Scene, not a separate feature.
 *
 * The AI Gen panel's "Local motion preview" renders a camera move over a still
 * in the browser; as a scene mode it does the same thing to a hop, so a scene
 * can be built with no cloud worker at all. Two things silently rot: the frame
 * arithmetic — a local hop is bounded by a frame budget rather than by Wan's 81
 * frames, so its duration cap moves with the frame rate — and the wiring that
 * keeps a local hop from being posted to the generations API, which would queue
 * a cloud render the user did not ask for.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { maxHopSec, sceneHopMaxSec } from "../lib/ai-scene/group";
import {
	clampLocalMotionFps,
	DEFAULT_LOCAL_MOTION,
	LOCAL_MOTION_FPS_CHOICES,
	LOCAL_MOTION_MAX_FRAMES,
	LOCAL_MOTION_MAX_STRENGTH,
	LOCAL_MOTION_MIN_FRAMES,
	localMotionFrames,
	localMotionMaxSec,
	localMotionPlan,
	resolveLocalMotion,
} from "../lib/ai-scene/local-motion";
import {
	type AiSceneExt,
	parseExtensions,
	serializeExtensions,
} from "../lib/editor/extensions";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("an unset recipe still resolves to a renderable plan", () => {
	// Every local scene created before these settings existed has no localMotion
	// at all, and Generate has to work on it without the user opening the block.
	assert.deepEqual(resolveLocalMotion(undefined), DEFAULT_LOCAL_MOTION);
	assert.deepEqual(resolveLocalMotion({}), DEFAULT_LOCAL_MOTION);
	assert.deepEqual(resolveLocalMotion({ strengthX: 30 }), {
		...DEFAULT_LOCAL_MOTION,
		strengthX: 30,
	});
});

test("drift is clamped to the range the sliders offer", () => {
	// The pipeline takes pixels and a negative or enormous one warps the frame
	// into garbage rather than failing, so it never reaches it.
	assert.equal(resolveLocalMotion({ strengthX: -5 }).strengthX, 0);
	assert.equal(
		resolveLocalMotion({ strengthY: 4000 }).strengthY,
		LOCAL_MOTION_MAX_STRENGTH,
	);
	assert.equal(
		resolveLocalMotion({ strengthX: Number.NaN }).strengthX,
		DEFAULT_LOCAL_MOTION.strengthX,
	);
});

test("a frame rate snaps to one that is offered", () => {
	// The recipe is also written by MCP, which can pass anything.
	for (const fps of LOCAL_MOTION_FPS_CHOICES) {
		assert.equal(clampLocalMotionFps(fps), fps);
	}
	assert.equal(clampLocalMotionFps(13), 12);
	assert.equal(clampLocalMotionFps(1000), 24);
	assert.equal(clampLocalMotionFps(0), 6);
	assert.equal(clampLocalMotionFps("nope"), DEFAULT_LOCAL_MOTION.fps);
});

test("the duration cap is the frame budget spread over the frame rate", () => {
	// This is the whole reason the cap cannot come from a backend name: raising
	// the rate buys smoothness by shortening the segment.
	assert.equal(localMotionMaxSec(6), 8);
	assert.equal(localMotionMaxSec(12), 4);
	assert.equal(localMotionMaxSec(24), 2);
	assert.equal(
		localMotionMaxSec(DEFAULT_LOCAL_MOTION.fps),
		LOCAL_MOTION_MAX_FRAMES / DEFAULT_LOCAL_MOTION.fps,
	);
});

test("frames follow the requested duration, inside the budget", () => {
	assert.equal(localMotionFrames(1, 12), 12);
	assert.equal(localMotionFrames(2, 12), 24);
	// A hop left at the 5s default asks for 60 frames and gets the budget.
	assert.equal(localMotionFrames(5, 12), LOCAL_MOTION_MAX_FRAMES);
	// Below the floor a WebM is not a clip.
	assert.equal(localMotionFrames(0.05, 12), LOCAL_MOTION_MIN_FRAMES);
	assert.equal(localMotionFrames(0, 12), LOCAL_MOTION_MIN_FRAMES);
});

test("the plan reports the length it will actually be, not the one asked for", () => {
	// Frames are the quantum, so the clip snaps to this on landing. A plan that
	// echoed the request back would make the resize look like a bug.
	const capped = localMotionPlan({ durationSec: 5 });
	assert.equal(capped.frames, LOCAL_MOTION_MAX_FRAMES);
	assert.equal(capped.fps, DEFAULT_LOCAL_MOTION.fps);
	assert.equal(capped.durationSec, 4);

	const exact = localMotionPlan({ durationSec: 2, settings: { fps: 12 } });
	assert.equal(exact.frames, 24);
	assert.equal(exact.durationSec, 2);

	const rounded = localMotionPlan({ durationSec: 1.04, settings: { fps: 24 } });
	assert.equal(rounded.frames, 25);
	assert.equal(
		rounded.durationSec,
		1.04,
		"25 frames at 24fps is 1.04s, and that is what the clip becomes",
	);
});

test("a local scene's hop cap comes from the scene, a cloud scene's from Wan", () => {
	assert.equal(sceneHopMaxSec({ mode: "t2v" }), maxHopSec());
	assert.equal(sceneHopMaxSec({ mode: "i2v" }), maxHopSec());
	assert.equal(sceneHopMaxSec({ mode: "local" }), localMotionMaxSec(12));
	assert.equal(
		sceneHopMaxSec({ mode: "local", localMotion: { fps: 6 } }),
		8,
		"a slower rate buys a longer segment out of the same budget",
	);
});

test("the local recipe survives the merge-field round trip", () => {
	// Losing localMotion means Regenerate quietly renders a different move;
	// losing localRenderMode means the UI cannot say which path produced the
	// clip already on the timeline.
	const scene: AiSceneExt = {
		id: "scene-1",
		mode: "local",
		localMotion: { strengthX: 24, strengthY: 0, fps: 15 },
		clipIds: ["clip-a"],
		segments: [
			{
				clipId: "clip-a",
				motionPrompt: "slow push in",
				startFrameUrl: "https://x/still.png",
				durationSec: 3.2,
				sortOrder: 0,
				status: "done",
				localRenderMode: "geometric",
			},
		],
	};
	const round = parseExtensions(
		serializeExtensions({ v: 1, aiScenes: { "scene-1": scene } }),
	);
	assert.deepEqual(round?.aiScenes?.["scene-1"], scene);
});

test("a local hop never reaches the generations API", () => {
	// Posting one would queue a Wan render on a worker — the exact cost the mode
	// exists to avoid — and stamp a generation id onto a scene that has none.
	const generate = read("packages/actioneditor-editor/services/ai-scene-generate.ts");
	const localBranch = generate.indexOf('scene.mode === "local"');
	assert.ok(localBranch > 0, "generateAiSceneHop branches on the local mode");
	assert.ok(
		localBranch < generate.indexOf("/api/ai-content/generate"),
		"the branch returns before the first POST, not after it",
	);
	assert.ok(
		/startLocalSceneHopJob\(/.test(generate),
		"it hands off to the local job registry instead",
	);
});

test("local mode's only requirement is a start still", () => {
	// It animates a still, so an empty start is a hard stop rather than the
	// silent fall back to text-to-video the cloud modes allow.
	const generate = read("packages/actioneditor-editor/services/ai-scene-generate.ts");
	const blocker = generate.slice(
		generate.indexOf("export function hopBlocker"),
		generate.indexOf("function bodyForHop"),
	);
	const localRule = blocker.indexOf('scene.mode === "local"');
	assert.ok(localRule > 0, "hopBlocker has a local rule");
	assert.ok(
		localRule < blocker.indexOf("end-only"),
		"it is checked first, or the i2v message would tell the user to switch modes",
	);
	assert.ok(/needs a start still/.test(blocker), "and it says what is missing");
});

test("a local render outlives the inspector that started it", () => {
	// Selecting another clip unmounts the section. A job owned by it would be
	// aborted mid-render, leaving a pending block nothing would ever fill.
	const jobs = read("packages/actioneditor-editor/services/ai-scene-local-jobs.ts");
	assert.ok(
		/^const jobs = new Map/m.test(jobs),
		"the job registry is module state, not component state",
	);
	assert.ok(
		/status: "idle"/.test(jobs),
		"an abort returns the hop to editable rather than marking it broken",
	);
	assert.ok(
		/landHopBlob\(/.test(jobs),
		"the WebM lands through the same path a cloud MP4 does",
	);
	const section = read(
		"packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx",
	);
	assert.ok(
		/useLocalSceneHopJob\(segment\.clipId\)/.test(section),
		"the section re-attaches by clip id",
	);
	assert.ok(
		/abortLocalSceneHopJob\(segment\.clipId\)/.test(section),
		"and can stop it",
	);
});

test("Local is offered everywhere the other modes are", () => {
	const section = read(
		"packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx",
	);
	assert.ok(
		/const MODES: Array<AiSceneExt\["mode"\]> = \["t2v", "i2v", "local"\];/.test(section),
		"the Inspector's mode chips include it",
	);
	const messages = JSON.parse(
		read("lib/i18n/messages/en/inspectorSections.json"),
	) as { aiSceneInspectorSection: { modes: { local: { label: string } } } };
	assert.equal(messages.aiSceneInspectorSection.modes.local.label, "Local");
	assert.ok(
		/scene\.mode === "local" && \(\s*<LocalMotionControls/.test(section),
		"and its settings show only in that mode",
	);

	const button = read(
		"packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx",
	);
	assert.ok(
		/newAiScene\("local"\)/.test(button),
		"the timeline + can create one",
	);

	const tool = readSource("lib/mcp/tools/editor.ts");
	assert.ok(
		/enum: \["t2v", "i2v", "local"\]/.test(tool),
		"editor_ai_scene accepts it",
	);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		/args\.mode === "local"/.test(ops),
		"and the op actually validates it through rather than falling back to t2v",
	);
});

console.log("ai-scene-local-motion tests passed");
