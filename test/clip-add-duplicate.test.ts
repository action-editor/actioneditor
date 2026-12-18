/**
 * Duplicate and paste both add a clip with the source's in/out points, volume,
 * effects, keyframes and placement, and the executor's clip/add ignored all of
 * it. A duplicated clip came back from second 0 of the source at full volume
 * with no blur, no push-in and the default transform — found when a duplicated
 * dialogue segment played 6 dB hotter than the clip it was copied from.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import type { Project } from "../packages/actioneditor-core/src/types/project";

function makeProject(): Project {
	return {
		id: "p",
		name: "Test",
		createdAt: 0,
		modifiedAt: 0,
		settings: { width: 1920, height: 1080, frameRate: 30 },
		timeline: {
			duration: 30,
			tracks: [{ id: "t1", name: "V1", type: "video", clips: [], transitions: [] }],
			subtitles: [],
			markers: [],
		},
		mediaLibrary: { items: [{ id: "m1", name: "a.mp4", type: "video", metadata: { duration: 200 } }], folders: [] },
	} as unknown as Project;
}

const add = (params: Record<string, unknown>): Action =>
	({ type: "clip/add", id: "add-1", timestamp: Date.now(), params }) as Action;

test("an added clip keeps the in point, volume, effects, keyframes and transform it was given", async () => {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const effects = [{ id: "fx", type: "blur", params: { radius: 22 }, enabled: true }];
	const keyframes = [{ id: "k", time: 0, property: "scale.x", value: 1, easing: "linear" }];
	const transform = {
		position: { x: 10, y: 0 },
		scale: { x: 1.1, y: 1.1 },
		rotation: 0,
		anchor: { x: 0.5, y: 0.5 },
		opacity: 1,
		fitMode: "cover",
	};
	const result = await executor.execute(
		add({ trackId: "t1", mediaId: "m1", startTime: 5, duration: 4, inPoint: 57.85, outPoint: 61.85, volume: 0.49, effects, keyframes, transform }),
		project,
	);
	assert.ok(result.success, result.error?.message);
	const clip = project.timeline.tracks[0].clips[0];
	assert.equal(clip.inPoint, 57.85);
	assert.equal(clip.outPoint, 61.85);
	assert.equal(clip.volume, 0.49);
	assert.deepEqual(clip.effects, effects);
	assert.notEqual(clip.effects, effects, "copied, so editing the duplicate leaves the source alone");
	assert.deepEqual(clip.keyframes, keyframes);
	assert.deepEqual(clip.transform, transform);
});

test("a plain add still gets the defaults", async () => {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	await executor.execute(add({ trackId: "t1", mediaId: "m1", startTime: 0, duration: 3 }), project);
	const clip = project.timeline.tracks[0].clips[0];
	assert.equal(clip.inPoint, 0);
	assert.equal(clip.outPoint, 3);
	assert.equal(clip.volume, 1);
	assert.deepEqual(clip.effects, []);
	assert.deepEqual(clip.keyframes, []);
	assert.equal(clip.transform.scale.x, 1);
});
