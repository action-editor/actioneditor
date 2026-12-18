import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MAX_LINES_PER_SCENE,
	buildSceneCast,
	capLineToScene,
	generateHopLines,
	liveSceneDraftFields,
	mergeStoryboardScenes,
	moveSceneOrder,
	oneLine,
	parseSceneLines,
	persistedSceneOrder,
	planSceneStills,
	sceneBlocksGenerate,
	sceneCardIsRunning,
	sceneFit,
	sceneOrderAfterMove,
	speakerFaceHint,
	spillScriptAcrossScenes,
	takeMatchingScene,
	takeScriptForRegen,
} from "../lib/ai-content/storyboard";

test("one scene allows one line and blocks a second", () => {
	assert.equal(MAX_LINES_PER_SCENE, 1);
	const one = sceneFit({
		motionPrompt: "street interview",
		durationSec: 5,
		lines: [{ avatarId: "a", script: "Hi", startSec: 0 }],
	});
	assert.equal(one.blockers.length, 0);
	assert.equal(
		sceneBlocksGenerate({
			motionPrompt: "x",
			durationSec: 5,
			lines: [
				{ script: "one", startSec: 0 },
				{ script: "two", startSec: 2 },
			],
		}),
		true,
	);
	assert.deepEqual(oneLine(parseSceneLines([
		{ avatarId: "a", script: "", startSec: 0 },
		{ avatarId: "b", script: "Hey", startSec: 2 },
	])).map((l) => l.script), ["Hey"]);
});

test("two avatars require a speaker when there is a line", () => {
	const missing = sceneFit(
		{
			motionPrompt: "x",
			durationSec: 5,
			lines: [{ script: "Hi", startSec: 0 }],
		},
		{ avatarCount: 2 },
	);
	assert.ok(missing.blockers.some((b) => /which avatar/i.test(b)));
	const ok = sceneFit(
		{
			motionPrompt: "x",
			durationSec: 5,
			lines: [{ avatarId: "ann", script: "Hi", startSec: 0 }],
		},
		{ avatarCount: 2 },
	);
	assert.equal(ok.blockers.length, 0);
	assert.ok(ok.notes.some((n) => /lip-sync/i.test(n)));
	assert.ok(ok.notes.some((n) => /before or after/i.test(n)));
});

test("overlong scripts continue on later scenes", () => {
	const long = sceneFit({
		motionPrompt: "x",
		durationSec: 5,
		lines: [
			{
				script:
					"one two three four five six seven eight nine ten eleven twelve thirteen",
				startSec: 0,
			},
		],
	});
	assert.equal(long.blockers.length, 0);
	assert.ok(long.notes.some((n) => /continues on 1 more scene/i.test(n)));
	const capped = capLineToScene([
		{
			avatarId: "ann",
			script:
				"one two three four five six seven eight nine ten eleven twelve thirteen",
			startSec: 0,
		},
	]);
	assert.equal(capped.lines[0].script.split(/\s+/).length, 12);
	assert.deepEqual(capped.overflow.map((l) => l.script), ["thirteen"]);
	assert.equal(capped.overflow[0].avatarId, "ann");
});

test("spill puts leftover words on the next empty scene or inserts one", () => {
	const thirteen =
		"one two three four five six seven eight nine ten eleven twelve thirteen";
	const insert = spillScriptAcrossScenes(
		[
			{
				sortOrder: 0,
				motionPrompt: "walk",
				durationSec: 5,
				lines: [{ avatarId: "ann", script: thirteen, startSec: 0 }],
			},
		],
		0,
		{
			newScene: (sortOrder, avatarId) => ({
				sortOrder,
				motionPrompt: "",
				durationSec: 5,
				lines: [{ avatarId, script: "", startSec: 0 }],
			}),
		},
	);
	assert.equal(insert.length, 2);
	assert.equal(insert[0].lines[0].script.split(/\s+/).length, 12);
	assert.equal(insert[1].lines[0].script, "thirteen");
	assert.equal(insert[1].motionPrompt, "walk");

	const absorb = spillScriptAcrossScenes(
		[
			{
				sortOrder: 0,
				motionPrompt: "walk",
				durationSec: 5,
				lines: [{ avatarId: "ann", script: thirteen, startSec: 0 }],
			},
			{
				sortOrder: 1,
				motionPrompt: "",
				durationSec: 5,
				lines: [{ script: "", startSec: 0 }],
			},
		],
		0,
		{
			newScene: (sortOrder) => ({
				sortOrder,
				motionPrompt: "nope",
				durationSec: 5,
				lines: [{ script: "", startSec: 0 }],
			}),
		},
	);
	assert.equal(absorb.length, 2);
	assert.equal(absorb[1].lines[0].script, "thirteen");
	assert.equal(absorb[1].motionPrompt, "walk");

	const skipFilled = spillScriptAcrossScenes<
		{
			sortOrder: number;
			motionPrompt: string;
			durationSec: number;
			lines: { avatarId?: string; script: string; startSec: number }[];
			outputUrl?: string;
		}
	>(
		[
			{
				sortOrder: 0,
				motionPrompt: "walk",
				durationSec: 5,
				lines: [{ avatarId: "ann", script: thirteen, startSec: 0 }],
			},
			{
				sortOrder: 1,
				motionPrompt: "other",
				durationSec: 2,
				lines: [{ script: "Hey", startSec: 0 }],
				outputUrl: "https://cdn.example/b.mp4",
			},
		],
		0,
		{
			newScene: (sortOrder) => ({
				sortOrder,
				motionPrompt: "",
				durationSec: 5,
				lines: [{ script: "", startSec: 0 }],
			}),
		},
	);
	assert.equal(skipFilled.length, 3);
	assert.equal(skipFilled[1].lines[0].script, "thirteen");
	assert.equal(skipFilled[2].lines[0].script, "Hey");
});

test("cast keeps avatar, voice, still, and left/right from avatar order", () => {
	const cast = buildSceneCast(
		[{ avatarId: "bob", voiceId: "am_echo", script: "First", startSec: 1 }],
		{
			fallbackVoice: "unused",
			avatarOrder: ["ann", "bob"],
			stillsByAvatar: { bob: "https://cdn.example/bob.jpg" },
		},
	);
	assert.equal(cast.length, 1);
	assert.equal(cast[0].name, "bob");
	assert.equal(cast[0].startSec, 1);
	assert.equal(cast[0].hint, "right");
	assert.equal(cast[0].referenceImage, "https://cdn.example/bob.jpg");
	assert.equal(cast[0].voiceId, "am_echo");
	assert.equal(speakerFaceHint("ann", ["ann", "bob"]), "left");
	assert.equal(speakerFaceHint("bob", ["ann", "bob"]), "right");
});

test("shared scene keeps both avatars when only one speaks", () => {
	const plan = planSceneStills({
		avatars: [
			{ avatarId: "ann", imageUrl: "https://cdn.example/a.jpg" },
			{ avatarId: "bob", imageUrl: "https://cdn.example/b.jpg" },
		],
		objects: [],
		layout: "shared_scene",
		lines: [{ avatarId: "bob", script: "Hi", startSec: 0 }],
	});
	assert.equal(plan.mode, "collage");
	assert.deepEqual(plan.stills, [
		"https://cdn.example/a.jpg",
		"https://cdn.example/b.jpg",
	]);
	assert.equal(plan.tileLayout, "shared_left_right");
});

test("moving a scene keeps prompt, lines, and clip together", () => {
	const scenes = [
		{
			sortOrder: 0,
			motionPrompt: "first",
			outputUrl: "https://cdn.example/a.mp4",
			lines: [{ script: "Hi", startSec: 0 }],
		},
		{
			sortOrder: 1,
			motionPrompt: "second",
			outputUrl: "https://cdn.example/b.mp4",
			lines: [{ script: "Hey", startSec: 0 }],
		},
		{
			sortOrder: 2,
			motionPrompt: "third",
			outputUrl: "https://cdn.example/c.mp4",
			lines: [{ script: "Bye", startSec: 0 }],
		},
	];
	const moved = moveSceneOrder(scenes, 2, 0);
	assert.deepEqual(
		moved.map((s) => s.motionPrompt),
		["third", "first", "second"],
	);
	assert.deepEqual(
		moved.map((s) => s.outputUrl),
		[
			"https://cdn.example/c.mp4",
			"https://cdn.example/a.mp4",
			"https://cdn.example/b.mp4",
		],
	);
	assert.deepEqual(
		moved.map((s) => s.lines[0].script),
		["Bye", "Hi", "Hey"],
	);
	assert.deepEqual(
		moved.map((s) => s.sortOrder),
		[0, 1, 2],
	);
	assert.deepEqual(sceneOrderAfterMove([0, 1, 2], 2, 0), [2, 0, 1]);
	assert.deepEqual(persistedSceneOrder([2, 0, 3, 1], [0, 1, 2]), [2, 0, 1]);
});

test("refetch matches the moved clip by URL, not by old sort_order", () => {
	const prev = [
		{
			key: "b",
			sortOrder: 0,
			outputUrl: "https://cdn.example/b.mp4",
			motionPrompt: "second",
		},
		{
			key: "a",
			sortOrder: 1,
			outputUrl: "https://cdn.example/a.mp4",
			motionPrompt: "first",
		},
	];
	const used = new Set<string>();
	const first = takeMatchingScene(prev, used, {
		sort_order: 0,
		output_url: "https://cdn.example/b.mp4",
	});
	const second = takeMatchingScene(prev, used, {
		sort_order: 1,
		output_url: "https://cdn.example/a.mp4",
	});
	assert.equal(first?.key, "b");
	assert.equal(second?.key, "a");
	assert.equal(first?.motionPrompt, "second");
});

test("storyboard merge keeps a draft in place and clips with their cards", () => {
	const prev = [
		{ key: "draft", sortOrder: 0, outputUrl: null, motionPrompt: "todo" },
		{
			key: "b",
			sortOrder: 1,
			outputUrl: "https://cdn.example/b.mp4",
			motionPrompt: "second",
		},
		{
			key: "a",
			sortOrder: 2,
			outputUrl: "https://cdn.example/a.mp4",
			motionPrompt: "first",
		},
	];
	const live = [
		{
			sort_order: 0,
			output_url: "https://cdn.example/b.mp4",
			motion_prompt: "second",
		},
		{
			sort_order: 1,
			output_url: "https://cdn.example/a.mp4",
			motion_prompt: "first",
		},
	];
	const merged = mergeStoryboardScenes(prev, live, (row, existing) => ({
		key: existing?.key ?? `seg-${row.sort_order}`,
		sortOrder: row.sort_order,
		outputUrl: row.output_url,
		motionPrompt: existing?.motionPrompt ?? row.motion_prompt ?? "",
	}));
	assert.deepEqual(
		merged.map((s) => s.key),
		["draft", "b", "a"],
	);
	assert.deepEqual(
		merged.map((s) => s.outputUrl),
		[null, "https://cdn.example/b.mp4", "https://cdn.example/a.mp4"],
	);
	assert.deepEqual(
		merged.map((s) => s.sortOrder),
		[0, 1, 2],
	);
});

test("generate sends the capped hop when leftover scenes already exist", () => {
	const thirteen =
		"one two three four five six seven eight nine ten eleven twelve thirteen";
	const original = [{ avatarId: "ann", script: thirteen, startSec: 0 }];
	const capped = capLineToScene(original).lines;
	assert.equal(
		generateHopLines({ original, capped, hasStoryline: false })[0]?.script,
		thirteen,
	);
	assert.equal(
		generateHopLines({ original, capped, hasStoryline: true })[0]?.script.split(
			/\s+/,
		).length,
		12,
	);
});

test("generating bar stays on the scene id after sort remaps", () => {
	const running = { key: "draft-0", id: "scene-a", sortOrder: 0 };
	assert.equal(
		sceneCardIsRunning(
			{ key: "scene-a", id: "scene-a", sortOrder: 2 },
			running,
		),
		true,
	);
	assert.equal(
		sceneCardIsRunning(
			{ key: "leftover", id: "scene-b", sortOrder: 0 },
			running,
		),
		false,
	);
	assert.equal(
		sceneCardIsRunning(
			{ key: "draft-0", sortOrder: 0 },
			{ key: "draft-0", sortOrder: 0 },
		),
		true,
	);
});

test("finishing clip attaches to the empty hop, not a leftover", () => {
	const prev: {
		key: string;
		id?: string;
		sortOrder: number;
		outputUrl?: string | null;
	}[] = [
		{ key: "hop0", id: "scene-0", sortOrder: 0, outputUrl: null },
		{ key: "left1", id: "scene-1", sortOrder: 1, outputUrl: null },
		{ key: "left2", id: "scene-2", sortOrder: 2, outputUrl: null },
	];
	const live = [
		{
			sort_order: 0,
			output_url: "https://cdn.example/hop0.mp4",
			storyline_scene_id: "scene-0",
		},
	];
	const merged = mergeStoryboardScenes(prev, live, (row, existing) => ({
		key: existing?.key ?? `seg-${row.sort_order}`,
		id: existing?.id ?? row.storyline_scene_id,
		sortOrder: existing?.sortOrder ?? row.sort_order,
		outputUrl: row.output_url ?? existing?.outputUrl ?? null,
	}));
	assert.deepEqual(
		merged.map((s) => s.key),
		["hop0", "left1", "left2"],
	);
	assert.equal(merged[0].outputUrl, "https://cdn.example/hop0.mp4");
	assert.equal(merged[1].outputUrl, null);
	assert.equal(merged[2].outputUrl, null);
});

test("poll hydrate keeps a cleared motion prompt", () => {
	const prev = [
		{
			key: "scene-0",
			id: "scene-0",
			sortOrder: 0,
			motionPrompt: "",
			lines: [{ script: "old line", startSec: 0 }],
			outputUrl: "https://cdn.example/a.mp4",
		},
	];
	const live = [
		{
			sort_order: 0,
			output_url: "https://cdn.example/a.mp4",
			storyline_scene_id: "scene-0",
			motion_prompt: "old walk along the beach",
			script: "old line",
		},
	];
	const merged = mergeStoryboardScenes(prev, live, (row, existing) => {
		const draft = liveSceneDraftFields(existing, row);
		return {
			key: existing?.key ?? `seg-${row.sort_order}`,
			id: existing?.id ?? row.storyline_scene_id,
			sortOrder: row.sort_order,
			outputUrl: row.output_url,
			motionPrompt: draft.motionPrompt,
			lines: draft.lines,
		};
	});
	assert.equal(merged[0].motionPrompt, "");
	assert.equal(merged[0].lines[0]?.script, "old line");
});

test("poll hydrate keeps cleared narration", () => {
	const draft = liveSceneDraftFields(
		{
			motionPrompt: "walk",
			lines: [{ script: "", startSec: 0 }],
		},
		{
			motion_prompt: "walk",
			script: "say the old line",
			lines: [{ script: "say the old line", startSec: 0 }],
		},
	);
	assert.equal(draft.motionPrompt, "walk");
	assert.equal(draft.lines[0]?.script, "");
});

test("poll hydrate keeps a typed clip length instead of the last take", () => {
	const draft = liveSceneDraftFields(
		{
			motionPrompt: "walk",
			durationSec: 3,
			lines: [{ script: "", startSec: 0 }],
		},
		{
			motion_prompt: "walk",
			duration_sec: 5,
			script: "",
		},
	);
	assert.equal(draft.durationSec, 3);
	assert.equal(draft.lines[0]?.script, "");
});

test("poll hydrate uses live draft when there is no local card", () => {
	const draft = liveSceneDraftFields(undefined, {
		motion_prompt: "from server",
		script: "hello",
	});
	assert.equal(draft.motionPrompt, "from server");
	assert.equal(draft.lines[0]?.script, "hello");
});

test("regenerate uses a cleared line, a typed-back line, or the previous take", () => {
	assert.equal(
		takeScriptForRegen({
			resolved: undefined,
			previous: "old line",
			script: "",
			lines: [{ script: "", startSec: 0 }],
		}),
		undefined,
	);
	assert.equal(
		takeScriptForRegen({
			resolved: "hello again",
			previous: "old line",
			script: "hello again",
			lines: [{ script: "hello again", startSec: 0 }],
		}),
		"hello again",
	);
	assert.equal(
		takeScriptForRegen({
			resolved: undefined,
			previous: "old line",
		}),
		"old line",
	);
	assert.equal(
		takeScriptForRegen({
			resolved: undefined,
			previous: "old line",
			liveLines: [{ script: "", startSec: 0 }],
		}),
		undefined,
	);
	assert.equal(
		takeScriptForRegen({
			resolved: undefined,
			previous: "old line",
			liveLines: [{ script: "typed on the card", startSec: 0 }],
		}),
		"typed on the card",
	);
});
