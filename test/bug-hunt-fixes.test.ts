/**
 * Regression tests for the bugs found in the bug hunt at commit 4d38a15.
 * Each test failed before its fix.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { firstJsonObject, parseQwen9AgentTurn } from "../lib/fleet/agent-dispatch";
import { isScheduleDue } from "../lib/fleet/cron-schedule";
import { pickWarmSharedBox } from "../lib/fleet/dedicated";
import { parseCudaVersion } from "../lib/fleet/dedicated";
import { parseFleetEnv } from "../lib/fleet/env";
import { gpuArchitecture } from "../lib/fleet/gpu-arch";
import { isChromePageTool } from "../lib/fleet/browser-editor-replica";
import { mergePrefetchHeartbeat } from "../lib/fleet/prefetch-status";
import type { MachineView } from "../lib/fleet/types";
import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import { ActionValidator } from "../packages/actioneditor-core/src/actions/action-validator";
import { InverseActionGenerator } from "../packages/actioneditor-core/src/actions/inverse-action-generator";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import type { Project } from "../packages/actioneditor-core/src/types/project";

// ─── Fleet ───────────────────────────────────────────────────────────────────

test("a cron whose minute is not a multiple of 15 still fires once a day", () => {
	let due = 0;
	const start = Date.UTC(2024, 0, 1);
	for (let m = 0; m < 24 * 60; m++) {
		if (isScheduleDue({ cronExpr: "7 9 * * *", lastRunAt: null, now: new Date(start + m * 60_000) })) due++;
	}
	// Due for every minute of the 09:00 slot while lastRunAt is null.
	assert.equal(due, 15);
	assert.equal(
		isScheduleDue({
			cronExpr: "7 9 * * *",
			lastRunAt: new Date(start + 9 * 3600_000 + 60_000).toISOString(),
			now: new Date(start + 9 * 3600_000 + 10 * 60_000),
		}),
		false,
		"already ran in this slot",
	);
});

test("FLEET_MIN_CUDA is on the same scale as an offer's CUDA version", () => {
	const cfg = parseFleetEnv({ FLEET_MIN_CUDA: "12.4" });
	assert.ok((parseCudaVersion("12.8") ?? 0) >= cfg.minCuda, "12.8 meets 12.4");
	assert.ok((parseCudaVersion("12.10") ?? 0) >= cfg.minCuda, "12.10 meets 12.4");
	assert.ok((parseCudaVersion("12.2") ?? 0) < cfg.minCuda, "12.2 does not");
	assert.equal(parseFleetEnv({}).minCuda, 12);
});

test("a user's own GPU machine is never the warm shared box", () => {
	const m = {
		instanceId: "L",
		provider: "own_gpu",
		dedicatedUserId: "u1",
		enabled: true,
		status: "ready",
		gpuMode: "idle",
	} as unknown as MachineView;
	assert.equal(pickWarmSharedBox([m], [], Date.now()), null);
});

test("RTX 5000 workstation cards are not Blackwell", () => {
	assert.equal(gpuArchitecture("NVIDIA RTX 5000 Ada Generation"), "ada");
	assert.equal(gpuArchitecture("Quadro RTX 5000"), "turing");
	assert.equal(gpuArchitecture("NVIDIA GeForce RTX 5090"), "blackwell");
	assert.equal(gpuArchitecture("RTX 5070"), "blackwell");
});

test("SVG and the face-compare sidecar are not Chrome page work", () => {
	assert.equal(isChromePageTool("editor_add_svg"), false);
	assert.equal(isChromePageTool("editor_compare_media"), false);
	assert.equal(isChromePageTool("editor_export_video"), true);
});

test("a bundle that finished downloading is no longer reported as downloading", () => {
	const first = mergePrefetchHeartbeat(null, { running: true, current: "wan-i2v-14b", done: [], failed: [] });
	const second = mergePrefetchHeartbeat(first, { running: false, current: null, done: ["qwen-image"], failed: [] });
	assert.deepEqual(second.bundles, { "qwen-image": "ready" });
});

test("a tool call after prose with braces is still read as a tool call", () => {
	assert.deepEqual(firstJsonObject('Plan {step} then {"tool":"probe","args":{}}'), { tool: "probe", args: {} });
	const turn = parseQwen9AgentTurn('Plan {step} then {"tool":"probe","args":{}}');
	assert.equal(turn.kind, "tool");
});

// ─── Editor actions ──────────────────────────────────────────────────────────

function clip(id: string, startTime: number, inPoint: number, duration: number, extra: Record<string, unknown> = {}) {
	return {
		id,
		startTime,
		inPoint,
		outPoint: inPoint + duration,
		duration,
		trackId: "track-1",
		mediaId: "media-1",
		type: "video",
		transform: {},
		effects: [],
		keyframes: [],
		...extra,
	};
}

function makeProject(): Project {
	return {
		id: "p",
		name: "T",
		createdAt: 0,
		modifiedAt: 0,
		settings: {
			resolution: { width: 1920, height: 1080 },
			frameRate: 30,
			aspectRatio: "16:9",
			backgroundColor: "#000000",
			audioSampleRate: 48000,
		},
		timeline: {
			duration: 30,
			tracks: [
				{
					id: "track-1",
					name: "V1",
					type: "video",
					clips: [clip("a", 0, 0, 10), clip("b", 10, 5, 10), clip("c", 20, 2, 10)],
					transitions: [],
					locked: false,
					hidden: false,
					muted: false,
					solo: false,
				},
			],
			subtitles: [],
			markers: [],
		},
		mediaLibrary: { items: [{ id: "media-1", name: "a.mp4", type: "video" }], folders: [] },
	} as unknown as Project;
}

let seq = 0;
const action = (type: string, params: Record<string, unknown>): Action =>
	({ type, id: `${type}-${++seq}`, timestamp: Date.now(), params }) as Action;

const geo = (p: Project) =>
	p.timeline.tracks[0].clips.map((c) => [c.id, c.startTime, c.duration, c.inPoint, c.outPoint]);

test("a CRLF SRT file imports its subtitles", async () => {
	const project = makeProject();
	const ex = new ActionExecutor(new ActionHistory());
	const r = await ex.execute(
		action("subtitle/import", { srtContent: "1\r\n00:00:01,000 --> 00:00:02,000\r\nHi\r\n\r\n" }),
		project,
	);
	assert.ok(r.success, r.error?.message);
	assert.equal(project.timeline.subtitles.length, 1);
	assert.equal(project.timeline.subtitles[0].text, "Hi");
});

test("sliding a clip left shortens the previous clip and lengthens the next one's head", async () => {
	const project = makeProject();
	const ex = new ActionExecutor(new ActionHistory());
	const r = await ex.execute(action("clip/slide", { clipId: "b", delta: -1, prevClipId: "a", nextClipId: "c" }), project);
	assert.ok(r.success, r.error?.message);
	assert.deepEqual(geo(project), [
		["a", 0, 9, 0, 9],
		["b", 9, 10, 5, 15],
		["c", 19, 11, 1, 12],
	]);
});

test("sliding a clip right lengthens the previous clip and shortens the next one", async () => {
	const project = makeProject();
	const ex = new ActionExecutor(new ActionHistory());
	const r = await ex.execute(action("clip/slide", { clipId: "b", delta: 1, prevClipId: "a", nextClipId: "c" }), project);
	assert.ok(r.success, r.error?.message);
	assert.deepEqual(geo(project), [
		["a", 0, 11, 0, 11],
		["b", 11, 10, 5, 15],
		["c", 21, 9, 3, 12],
	]);
});

const withClips = (clips: unknown[], media: Record<string, unknown> = {}): Project => {
	const project = makeProject() as unknown as {
		timeline: { tracks: Array<{ clips: unknown[] }> };
		mediaLibrary: { items: Array<Record<string, unknown>> };
	};
	project.timeline.tracks[0].clips = clips;
	Object.assign(project.mediaLibrary.items[0], media);
	return project as unknown as Project;
};
const slide = (delta: number) => action("clip/slide", { clipId: "b", delta, prevClipId: "a", nextClipId: "c" });

test("sliding across gaps leaves the neighbours alone and stops at them", async () => {
	const project = withClips([clip("a", 0, 0, 5), clip("b", 15, 0, 5), clip("c", 30, 0, 5)]);
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(slide(-2), project)).success);
	assert.deepEqual(geo(project), [
		["a", 0, 5, 0, 5],
		["b", 13, 5, 0, 5],
		["c", 30, 5, 0, 5],
	]);
	// 8 s left of a gap that is 8 s wide stops against "a"; 20 s right stops against "c".
	assert.ok((await ex.execute(slide(-20), project)).success);
	assert.equal(geo(project)[1][1], 5);
	assert.ok((await ex.execute(slide(40), project)).success);
	assert.equal(geo(project)[1][1], 25);
	assert.deepEqual(geo(project)[2], ["c", 30, 5, 0, 5]);
});

test("a slide past a touching neighbour's length leaves it one frame long", async () => {
	const project = withClips([clip("a", 0, 0, 10), clip("b", 10, 0, 10), clip("c", 20, 0, 5)]);
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(slide(8), project)).success);
	const [a, b, c] = geo(project) as Array<[string, number, number, number, number]>;
	assert.ok(Math.abs(c[2] - 1 / 30) < 1e-9, `next keeps one frame, got ${c[2]}`);
	assert.ok(Math.abs(b[1] + b[2] - c[1]) < 1e-9, "the moved clip still touches the next one");
	assert.ok(Math.abs(a[2] - b[1]) < 1e-9, "the previous clip still touches the moved one");
});

test("a slide left stops where the next clip's media begins", async () => {
	// "c" starts 2 s into its media, so its head can come back 2 s at most.
	const project = makeProject();
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(slide(-5), project)).success);
	assert.deepEqual(geo(project), [
		["a", 0, 8, 0, 8],
		["b", 8, 10, 5, 15],
		["c", 18, 12, 0, 12],
	]);
});

test("a slide right stops where the previous clip's media ends", async () => {
	const project = withClips([clip("a", 0, 0, 10), clip("b", 10, 0, 10), clip("c", 20, 0, 10)], {
		metadata: { duration: 12 },
	});
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(slide(5), project)).success);
	assert.deepEqual(geo(project), [
		["a", 0, 12, 0, 12],
		["b", 12, 10, 0, 10],
		["c", 22, 8, 2, 10],
	]);
});

test("undo after a clamped slide puts every clip back", async () => {
	const project = withClips([clip("a", 0, 0, 10), clip("b", 10, 0, 10), clip("c", 20, 0, 5)]);
	const before = geo(project);
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(slide(8), project)).success);
	await ex.undo(project);
	assert.deepEqual(geo(project), before);
});

test("redoing a split brings the right half back under the same id", async () => {
	const project = makeProject();
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(action("clip/split", { clipId: "b", time: 13 }), project)).success);
	const right = project.timeline.tracks[0].clips.find((c) => c.startTime === 13)!.id;
	await ex.undo(project);
	await ex.redo(project);
	assert.ok(project.timeline.tracks[0].clips.some((c) => c.id === right));
});

test("two keyframes added in the same millisecond get distinct ids", async () => {
	const project = makeProject();
	const ex = new ActionExecutor(new ActionHistory());
	const realNow = Date.now;
	Date.now = () => 1000;
	try {
		await ex.execute(action("keyframe/add", { clipId: "a", time: 1, property: "opacity", value: 1 }), project);
		await ex.execute(action("keyframe/add", { clipId: "a", time: 2, property: "opacity", value: 0 }), project);
	} finally {
		Date.now = realNow;
	}
	const ids = project.timeline.tracks[0].clips[0].keyframes.map((k) => k.id);
	assert.equal(new Set(ids).size, 2);
});

test("undoing a keyframe removal keeps its easing and id", async () => {
	const project = makeProject();
	(project.timeline.tracks[0].clips[0] as { keyframes: unknown[] }).keyframes = [
		{ id: "kf-1", time: 1, property: "opacity", value: 0.5, easing: "ease-in" },
	];
	const ex = new ActionExecutor(new ActionHistory());
	assert.ok((await ex.execute(action("keyframe/remove", { clipId: "a", time: 1, property: "opacity" }), project)).success);
	await ex.undo(project);
	assert.deepEqual(
		project.timeline.tracks[0].clips[0].keyframes.map((k) => [k.id, k.easing]),
		[["kf-1", "ease-in"]],
	);
});

test("the validator rejects NaN and duplicate effect ids", () => {
	const project = makeProject();
	const v = new ActionValidator();
	assert.equal(v.validate(action("audio/setVolume", { clipId: "a", volume: Number.NaN }), project).valid, false);
	(project.timeline.tracks[0].clips[0] as { effects: unknown[] }).effects = [
		{ id: "e1", type: "blur", params: {}, enabled: true },
		{ id: "e2", type: "blur", params: {}, enabled: true },
	];
	assert.equal(
		v.validate(action("effect/reorder", { clipId: "a", effectIds: ["e1", "e1"] }), project).valid,
		false,
	);
});

test("undoing a clip or track delete keeps every field", () => {
	const project = makeProject();
	Object.assign(project.timeline.tracks[0].clips[0], { speed: 2, audioEffects: [] });
	Object.assign(project.timeline.tracks[0], { volume: 0.3, pan: -0.5 });
	const gen = new InverseActionGenerator();
	const clipInv = gen.generate(action("clip/remove", { clipId: "a" }), project) as unknown as { params: { clip: { speed?: number } } };
	assert.equal(clipInv.params.clip.speed, 2);
	const trackInv = gen.generate(action("track/remove", { trackId: "track-1" }), project) as unknown as {
		params: { track: { volume?: number; pan?: number } };
	};
	assert.equal(trackInv.params.track.volume, 0.3);
	assert.equal(trackInv.params.track.pan, -0.5);
});

test("two groups opened in the same millisecond stay separate", () => {
	const h = new ActionHistory();
	const realNow = Date.now;
	Date.now = () => 1_000_000;
	try {
		const g1 = h.beginGroup("A");
		h.push(action("clip/move", { clipId: "a", startTime: 1 }), action("clip/move", { clipId: "a", startTime: 0 }));
		h.endGroup();
		const g2 = h.beginGroup("B");
		h.push(action("clip/move", { clipId: "a", startTime: 2 }), action("clip/move", { clipId: "a", startTime: 1 }));
		h.endGroup();
		assert.notEqual(g1, g2);
		assert.equal(h.getGroupDescription(g2), "B");
		assert.equal(h.undoGroup().length, 1);
	} finally {
		Date.now = realNow;
	}
});

test("trimming the history shifts snapshot positions", () => {
	const h = new ActionHistory();
	for (let i = 0; i < 5; i++) h.push(action("clip/move", { clipId: "a", startTime: i }));
	h.createSnapshot("s");
	h.setMaxHistorySize(2);
	assert.equal(h.getSnapshots()[0]?.stackIndex, 2);
});
