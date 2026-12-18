/**
 * Still count → T2V / I2V / collage. Never invent a still; reject missing imageUrl.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assertChosenStills,
	collageGrid,
	hopStartStill,
	planAiContentStills,
} from "../lib/ai-content/stills";

test("0 stills is T2V", () => {
	const plan = planAiContentStills({ avatars: [], objects: [] });
	assert.equal(plan.mode, "t2v");
	assert.deepEqual(plan.stills, []);
	assert.deepEqual(plan.missing, []);
	assert.doesNotThrow(() => assertChosenStills(plan));
});

test("1 still is I2V", () => {
	const plan = planAiContentStills({
		avatars: [{ avatarId: "a1", imageUrl: "https://cdn.example/a.jpg" }],
		objects: [],
	});
	assert.equal(plan.mode, "i2v");
	assert.deepEqual(plan.stills, ["https://cdn.example/a.jpg"]);
	assert.equal(plan.tileLayout, "none");
});

test("avatar + object collages side by side", () => {
	const plan = planAiContentStills({
		avatars: [{ avatarId: "a1", imageUrl: "https://cdn.example/a.jpg" }],
		objects: [{ objectId: "o1", imageUrl: "https://cdn.example/o.jpg" }],
	});
	assert.equal(plan.mode, "collage");
	assert.equal(plan.stills.length, 2);
	assert.equal(plan.tileLayout, "side_by_side");
	assert.deepEqual(collageGrid(2, plan.tileLayout), { cols: 2, rows: 1 });
});

test("two objects with no avatar still collage", () => {
	const plan = planAiContentStills({
		avatars: [],
		objects: [
			{ objectId: "o1", imageUrl: "https://cdn.example/o1.jpg" },
			{ objectId: "o2", imageUrl: "https://cdn.example/o2.jpg" },
		],
	});
	assert.equal(plan.mode, "collage");
	assert.equal(plan.tileLayout, "side_by_side");
});

test("shared scene two avatars force left|right tiles", () => {
	const plan = planAiContentStills({
		avatars: [
			{ avatarId: "a1", imageUrl: "https://cdn.example/a1.jpg" },
			{ avatarId: "a2", imageUrl: "https://cdn.example/a2.jpg" },
		],
		objects: [],
		layout: "shared_scene",
	});
	assert.equal(plan.mode, "collage");
	assert.equal(plan.tileLayout, "shared_left_right");
});

test("alternate hop counts only that avatar plus every object", () => {
	const one = planAiContentStills({
		avatars: [
			{ avatarId: "a1", imageUrl: "https://cdn.example/a1.jpg" },
			{ avatarId: "a2", imageUrl: "https://cdn.example/a2.jpg" },
		],
		objects: [],
		layout: "alternate",
		hopAvatarId: "a1",
	});
	assert.equal(one.mode, "i2v");
	assert.deepEqual(one.stills, ["https://cdn.example/a1.jpg"]);

	const withObj = planAiContentStills({
		avatars: [
			{ avatarId: "a1", imageUrl: "https://cdn.example/a1.jpg" },
			{ avatarId: "a2", imageUrl: "https://cdn.example/a2.jpg" },
		],
		objects: [{ objectId: "o1", imageUrl: "https://cdn.example/o.jpg" }],
		layout: "alternate",
		hopAvatarId: "a1",
	});
	assert.equal(withObj.mode, "collage");
	assert.deepEqual(withObj.stills, [
		"https://cdn.example/a1.jpg",
		"https://cdn.example/o.jpg",
	]);
});

test("3–4 stills use a 2x2 grid; 5+ wrap", () => {
	const four = planAiContentStills({
		avatars: [{ avatarId: "a1", imageUrl: "https://cdn.example/a.jpg" }],
		objects: [
			{ objectId: "o1", imageUrl: "https://cdn.example/1.jpg" },
			{ objectId: "o2", imageUrl: "https://cdn.example/2.jpg" },
			{ objectId: "o3", imageUrl: "https://cdn.example/3.jpg" },
		],
	});
	assert.equal(four.tileLayout, "grid2x2");
	assert.deepEqual(collageGrid(4, "grid2x2"), { cols: 2, rows: 2 });
	assert.deepEqual(collageGrid(5, "wrap"), { cols: 3, rows: 2 });
});

test("selected item without imageUrl is rejected", () => {
	const plan = planAiContentStills({
		avatars: [{ avatarId: "a1" }],
		objects: [],
	});
	assert.deepEqual(plan.missing, [{ kind: "avatar", id: "a1" }]);
	assert.throws(
		() => assertChosenStills(plan),
		/missing imageUrl for a1/,
	);
	assert.throws(
		() =>
			assertChosenStills(
				planAiContentStills({
					avatars: [],
					objects: [{ objectId: "o1", imageUrl: "  " }],
				}),
			),
		/missing imageUrl for o1/,
	);
});

test("first hop uses the chosen still, not a leftover start_frame", () => {
	const leftover = hopStartStill({
		chosenStill: "https://cdn.example/chosen.jpg",
		sceneStartFrameUrl: "https://cdn.example/old-take.jpg",
		mode: "first",
		sortOrder: 0,
	});
	assert.equal(leftover.startImageUrl, "https://cdn.example/chosen.jpg");
	assert.equal(leftover.startFrameUrl, "https://cdn.example/chosen.jpg");
	const regen = hopStartStill({
		chosenStill: "https://cdn.example/chosen.jpg",
		sceneStartFrameUrl: "https://cdn.example/old-take.jpg",
		mode: "regenerate",
		sortOrder: 0,
	});
	assert.equal(regen.startImageUrl, "https://cdn.example/chosen.jpg");
	const expand = hopStartStill({
		chosenStill: "https://cdn.example/chosen.jpg",
		sceneStartFrameUrl: "https://cdn.example/old-take.jpg",
		mode: "expand",
		sortOrder: 1,
	});
	assert.deepEqual(expand, {});
	const laterRegen = hopStartStill({
		chosenStill: "https://cdn.example/chosen.jpg",
		mode: "regenerate",
		sortOrder: 1,
	});
	assert.deepEqual(laterRegen, {});
});
