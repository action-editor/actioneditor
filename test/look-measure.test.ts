import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildRatioFromLandmarks,
	editSourceStill,
	LOOK_LANDMARK,
	nextInspectTargets,
	pickClipLabel,
	pickWeightStill,
	poseClassFromLandmarks,
	scorePoseBuilds,
	snapColorWord,
	type LookPoint,
} from "../lib/vision/look-measure";

function points(partial: Record<number, LookPoint>): LookPoint[] {
	const list: LookPoint[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, visibility: 0 }));
	for (const [index, point] of Object.entries(partial)) list[Number(index)] = point;
	return list;
}

const standing = points({
	[LOOK_LANDMARK.leftEar]: { x: 0.46, y: 0.12, visibility: 1 },
	[LOOK_LANDMARK.rightEar]: { x: 0.54, y: 0.12, visibility: 1 },
	[LOOK_LANDMARK.leftShoulder]: { x: 0.38, y: 0.28, visibility: 1 },
	[LOOK_LANDMARK.rightShoulder]: { x: 0.62, y: 0.28, visibility: 1 },
	[LOOK_LANDMARK.leftHip]: { x: 0.42, y: 0.55, visibility: 1 },
	[LOOK_LANDMARK.rightHip]: { x: 0.58, y: 0.55, visibility: 1 },
	[LOOK_LANDMARK.leftKnee]: { x: 0.44, y: 0.75, visibility: 1 },
	[LOOK_LANDMARK.rightKnee]: { x: 0.56, y: 0.75, visibility: 1 },
	[LOOK_LANDMARK.leftAnkle]: { x: 0.44, y: 0.95, visibility: 1 },
	[LOOK_LANDMARK.rightAnkle]: { x: 0.56, y: 0.95, visibility: 1 },
});

test("pose class separates standing, sitting, lying, and crouching", () => {
	assert.equal(poseClassFromLandmarks(standing), "standing");
	const sitting = points({
		[LOOK_LANDMARK.leftShoulder]: { x: 0.4, y: 0.3, visibility: 1 },
		[LOOK_LANDMARK.rightShoulder]: { x: 0.6, y: 0.3, visibility: 1 },
		[LOOK_LANDMARK.leftHip]: { x: 0.42, y: 0.55, visibility: 1 },
		[LOOK_LANDMARK.rightHip]: { x: 0.58, y: 0.55, visibility: 1 },
		[LOOK_LANDMARK.leftKnee]: { x: 0.7, y: 0.56, visibility: 1 },
		[LOOK_LANDMARK.rightKnee]: { x: 0.74, y: 0.57, visibility: 1 },
	});
	assert.equal(poseClassFromLandmarks(sitting), "sitting");
	const lying = points({
		[LOOK_LANDMARK.leftShoulder]: { x: 0.2, y: 0.5, visibility: 1 },
		[LOOK_LANDMARK.rightShoulder]: { x: 0.28, y: 0.5, visibility: 1 },
		[LOOK_LANDMARK.leftHip]: { x: 0.7, y: 0.52, visibility: 1 },
		[LOOK_LANDMARK.rightHip]: { x: 0.78, y: 0.52, visibility: 1 },
	});
	assert.equal(poseClassFromLandmarks(lying), "lying");
	const crouching = points({
		[LOOK_LANDMARK.leftShoulder]: { x: 0.4, y: 0.35, visibility: 1 },
		[LOOK_LANDMARK.rightShoulder]: { x: 0.6, y: 0.35, visibility: 1 },
		[LOOK_LANDMARK.leftHip]: { x: 0.42, y: 0.55, visibility: 1 },
		[LOOK_LANDMARK.rightHip]: { x: 0.58, y: 0.55, visibility: 1 },
		[LOOK_LANDMARK.leftKnee]: { x: 0.4, y: 0.72, visibility: 1 },
		[LOOK_LANDMARK.rightKnee]: { x: 0.6, y: 0.72, visibility: 1 },
		[LOOK_LANDMARK.leftAnkle]: { x: 0.44, y: 0.6, visibility: 1 },
		[LOOK_LANDMARK.rightAnkle]: { x: 0.56, y: 0.6, visibility: 1 },
	});
	assert.equal(poseClassFromLandmarks(crouching), "crouching");
});

test("one photo of a pose is 50 and a heavier one pulls it down", () => {
	const alone = scorePoseBuilds([{ url: "a", action: "sitting", buildRatio: 1.2 }], (row) => row.action);
	assert.equal(alone[0]?.build, 50);
	const pair = scorePoseBuilds(
		[
			{ url: "a", action: "sitting", buildRatio: 1 },
			{ url: "b", action: "sitting", buildRatio: 2 },
		],
		(row) => row.action,
	);
	assert.equal(pair[0]?.build, 0);
	assert.equal(pair[1]?.build, 100);
	const standing = scorePoseBuilds(
		[
			{ url: "a", action: "sitting", buildRatio: 1 },
			{ url: "b", action: "sitting", buildRatio: 2 },
			{ url: "c", action: "standing", buildRatio: 1.4 },
		],
		(row) => row.action,
	);
	assert.equal(standing[2]?.build, 50);
	assert.equal(standing[0]?.build, 0);
});

test("a thinner photo pulls the previous score up", () => {
	const next = scorePoseBuilds(
		[
			{ url: "mid", action: "lying", buildRatio: 1.5 },
			{ url: "thin", action: "lying", buildRatio: 1 },
			{ url: "heavy", action: "lying", buildRatio: 2 },
		],
		(row) => row.action,
	);
	assert.equal(next[1]?.build, 0);
	assert.ok((next[0]?.build ?? 0) > 0 && (next[0]?.build ?? 0) < 100);
	assert.equal(next[2]?.build, 100);
});

test("side-on and a three-edge crop have no ratio", () => {
	assert.equal(
		buildRatioFromLandmarks(standing, { left: true, right: true, top: true, bottom: false }),
		null,
	);
	const side = points({
		...Object.fromEntries(
			standing.map((point, index) => [index, point.visibility ? point : undefined]).filter((entry) => entry[1]),
		),
	});
	side[LOOK_LANDMARK.leftShoulder] = { x: 0.5, y: 0.3, visibility: 1 };
	side[LOOK_LANDMARK.rightShoulder] = { x: 0.52, y: 0.3, visibility: 1 };
	assert.equal(buildRatioFromLandmarks(side), null);
	assert.ok((buildRatioFromLandmarks(standing) ?? 0) > 0);
});

test("color snap and clip margin", () => {
	assert.equal(snapColorWord(200, 30, 30), "red");
	assert.equal(
		pickClipLabel([
			{ label: "t-shirt", score: 0.4 },
			{ label: "hoodie", score: 0.39 },
		]),
		null,
	);
	assert.equal(
		pickClipLabel([
			{ label: "t-shirt", score: 0.6 },
			{ label: "hoodie", score: 0.2 },
		]),
		"t-shirt",
	);
});

test("inspect skips a refused still and a finished one", () => {
	const targets = nextInspectTargets(
		[
			{ url: "https://cdn/a.jpg", looksSkipped: "minor" },
			{ url: "https://cdn/b.jpg", inspectedAt: "t", buildRatio: 1 },
			{ url: "https://cdn/c.jpg" },
		],
		[],
		50,
	);
	assert.deepEqual(targets.map((row) => row.url), ["https://cdn/c.jpg"]);
});

test("edit count 2 walks back to the upload", () => {
	const rows = [
		{ url: "https://cdn/upload.jpg", origin: "upload" as const, editCount: 0 },
		{ url: "https://cdn/clothes.jpg", origin: "generated" as const, editCount: 1, editedFrom: ["https://cdn/upload.jpg"] },
		{
			url: "https://cdn/scene.jpg",
			origin: "generated" as const,
			editCount: 2,
			editedFrom: ["https://cdn/clothes.jpg"],
		},
	];
	const map = new Map(rows.map((row) => [row.url, row]));
	assert.equal(editSourceStill("https://cdn/scene.jpg", map)?.url, "https://cdn/upload.jpg");
	assert.equal(editSourceStill("https://cdn/clothes.jpg", map)?.url, "https://cdn/clothes.jpg");
});

test("weight trend picks the next thinner or heavier still of the same pose", () => {
	const rows = [
		{ url: "https://cdn/thin.jpg", action: "sitting", build: 20 },
		{ url: "https://cdn/mid.jpg", action: "sitting", build: 50 },
		{ url: "https://cdn/heavy.jpg", action: "sitting", build: 80 },
		{ url: "https://cdn/stand.jpg", action: "standing", build: 90 },
	];
	assert.equal(pickWeightStill(rows, "sitting", 50, "gain")?.url, "https://cdn/heavy.jpg");
	assert.equal(pickWeightStill(rows, "sitting", 50, "lose")?.url, "https://cdn/thin.jpg");
	assert.equal(pickWeightStill(rows, "sitting", 50, "maintain")?.url, "https://cdn/mid.jpg");
	assert.equal(pickWeightStill(rows, "sitting", 80, "gain")?.url, "https://cdn/heavy.jpg");
});
