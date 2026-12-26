/**
 * Where the face finder looks (packages/actioneditor-core/src/ai/face-looks.ts).
 *
 * The stand-in model sees a face the way the real one does: only when it fills enough of the square
 * it is given. test/browser/reframe-tool.spec.ts runs the real one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DetectedFace } from "../packages/actioneditor-core/src/ai/auto-reframe-engine";
import { type FaceCut, type FaceLookOptions, findFaces, joinFaces, squaresOver } from "../packages/actioneditor-core/src/ai/face-looks";

const face = (x: number, y: number, size: number, confidence = 0.9): DetectedFace => ({ x, y, width: size, height: size, confidence });

/** People in a frame, and a model that needs a face to be 12 % of what it is shown. */
function scene(width: number, height: number, people: DetectedFace[]) {
	const looks: Array<FaceCut | null> = [];
	const look = (cut: FaceCut | null) => {
		looks.push(cut);
		const area = cut ? { x: cut.x, y: cut.y, w: cut.side, h: cut.side } : { x: 0, y: 0, w: width, h: height };
		return people.filter(
			(p) =>
				p.width >= 0.12 * Math.max(area.w, area.h) &&
				p.x + p.width / 2 > area.x &&
				p.x + p.width / 2 < area.x + area.w &&
				p.y + p.height / 2 > area.y &&
				p.y + p.height / 2 < area.y + area.h,
		);
	};
	return { looks, find: (options?: FaceLookOptions) => findFaces({ width, height }, look, options) };
}

test("a close-up is found with one look at the whole frame", async () => {
	const { find, looks } = scene(1920, 1080, [face(700, 200, 420)]);
	assert.deepEqual(await find(), [face(700, 200, 420)]);
	assert.equal(looks.length, 1);
});

test("two people in a wide shot are found in the frame's squares, each once", async () => {
	const pair = [face(548, 184, 130), face(957, 200, 131)];
	const { find, looks } = scene(1664, 960, pair);
	assert.deepEqual((await find()).map((f) => f.x), [957, 548]);
	assert.equal(looks.length, 1 + 3, "the whole frame and three squares");
});

test("far faces take the smaller squares, and only when nobody else was found and the caller wants them", async () => {
	const far = scene(1664, 960, [face(900, 570, 62)]);
	assert.equal((await far.find()).length, 1);
	assert.ok(far.looks.length <= 25, `${far.looks.length} looks`);

	const quick = scene(1664, 960, [face(900, 570, 62)]);
	assert.deepEqual(await quick.find({ far: false }), []);
	assert.equal(quick.looks.length, 4);

	const both = scene(1664, 960, [face(548, 184, 130), face(900, 570, 62)]);
	assert.equal((await both.find()).length, 1);
	assert.equal(both.looks.length, 4);
});

test("a doubtful find counts in the whole frame, as it did, and not in a square", async () => {
	const doubtful = scene(1920, 1080, [face(700, 200, 420, 0.55)]);
	assert.equal((await doubtful.find()).length, 1);
	const between = scene(1080, 1920, [face(316, 745, 164, 0.58)]);
	assert.deepEqual(await between.find(), []);
});

test("half a face at a square's edge is left to the next square", async () => {
	const looks: Array<FaceCut | null> = [];
	const found = await findFaces({ width: 1600, height: 800 }, (cut) => {
		looks.push(cut);
		// The face spans 760 to 860: the first square ends at 800 and sees its left half.
		if (cut?.x === 0) return [face(760, 300, 40, 0.95)];
		if (cut?.x === 400) return [face(760, 300, 100, 0.8)];
		return [];
	});
	assert.deepEqual(found, [face(760, 300, 100, 0.8)]);
	assert.equal(looks.length, 4);
});

test("squares cover the frame, overlap by half, and are left out where one would be the frame", () => {
	assert.deepEqual(squaresOver(1000, 1000, 1000), []);
	assert.deepEqual(squaresOver(4000, 100, 100), [], "a strip is not cut into dozens");
	for (const [w, h, side] of [[1920, 1080, 1080], [1920, 1080, 540], [1080, 1920, 540], [1024, 1024, 512], [1664, 959, 479.5]]) {
		const cuts = squaresOver(w, h, side);
		const s = Math.floor(side);
		assert.ok(cuts.length > 1 && cuts.length <= 40, `${w}x${h}/${side}: ${cuts.length}`);
		assert.ok(cuts.every((c) => c.side === s && c.x >= 0 && c.y >= 0 && c.x + s <= w && c.y + s <= h));
		for (let y = 0; y < h; y += 37) for (let x = 0; x < w; x += 37) {
			const half = s / 2 - 2;
			const [fx, fy] = [Math.min(x, w - half), Math.min(y, h - half)];
			assert.ok(cuts.some((c) => fx >= c.x && fy >= c.y && fx + half <= c.x + s && fy + half <= c.y + s), `a face at ${fx},${fy} is whole in a square of ${w}x${h}/${side}`);
		}
	}
});

test("one face found twice is one, the better find; two faces side by side stay two", () => {
	assert.deepEqual(joinFaces([face(100, 100, 120, 0.79), face(115, 100, 86, 0.96)]), [face(115, 100, 86, 0.96)]);
	assert.equal(joinFaces([face(100, 100, 80), face(170, 100, 80)]).length, 2);
});

test("a face that was seen a moment ago is found with one look around its last place", async () => {
	const people = [face(710, 300, 200), face(1500, 420, 130)];
	const { find, looks } = scene(1920, 1080, people);
	assert.deepEqual(await find({ near: face(700, 300, 200) }), [people[0]]);
	assert.deepEqual(looks, [{ x: 500, y: 100, side: 600 }]);
	// In a corner the square stays inside the frame.
	const corner = scene(1920, 1080, [face(10, 5, 200)]);
	assert.equal((await corner.find({ near: face(0, 0, 200) })).length, 1);
	assert.deepEqual(corner.looks, [{ x: 0, y: 0, side: 600 }]);
});

test("not there, the frame is looked over as for anybody, unless the caller wants only that place", async () => {
	const gone = scene(1920, 1080, [face(1500, 420, 200)]);
	assert.deepEqual((await gone.find({ near: face(100, 300, 200) })).map((f) => f.x), [1500]);
	const only = scene(1920, 1080, [face(1500, 420, 200)]);
	assert.deepEqual(await only.find({ near: face(100, 300, 200), elsewhere: false }), []);
	assert.equal(only.looks.length, 1);
	// Somebody small behind that very place is not them either.
	const behind = scene(1920, 1080, [face(800, 350, 90)]);
	assert.deepEqual(await behind.find({ near: face(700, 300, 200), elsewhere: false }), []);
});

test("a doubtful find counts where the face just was, and not beside it", async () => {
	const near = { near: face(700, 300, 200), elsewhere: false };
	assert.equal((await scene(1920, 1080, [face(690, 310, 190, 0.55)]).find(near)).length, 1);
	assert.equal((await scene(1920, 1080, [face(900, 310, 190, 0.55)]).find(near)).length, 0);
	assert.equal((await scene(1920, 1080, [face(880, 310, 190, 0.9)]).find(near)).length, 1);
});
