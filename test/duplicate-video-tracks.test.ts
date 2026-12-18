/**
 * The export kept only the video track with the most footage and deleted the
 * rest, so a blurred cover copy behind a vertical clip vanished from the export
 * and, through the save that followed, from the template. Only true copies go.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { duplicateVideoTrackIds } from "../lib/editor/duplicate-video-tracks";

const clip = (mediaId: string, startTime: number, extra: Record<string, unknown> = {}) => ({
	mediaId,
	startTime,
	duration: 5,
	inPoint: 10,
	effects: [],
	transform: { scale: { x: 1, y: 1 } },
	...extra,
});

test("a layered layout keeps both video tracks", () => {
	const sharp = { id: "sharp", type: "video", clips: [clip("m1", 0), clip("m1", 5)] };
	const cover = {
		id: "cover",
		type: "video",
		clips: [
			clip("m2", 0, { effects: [{ type: "blur" }], transform: { scale: { x: 3.2, y: 3.2 } } }),
			clip("m2", 5, { effects: [{ type: "blur" }], transform: { scale: { x: 3.2, y: 3.2 } } }),
		],
	};
	assert.deepEqual(duplicateVideoTrackIds([sharp, cover]), []);
});

test("the same footage on the same source is still a layer when it is drawn differently", () => {
	const sharp = { id: "sharp", type: "video", clips: [clip("m1", 0)] };
	const blurred = { id: "blurred", type: "video", clips: [clip("m1", 0, { effects: [{ type: "blur" }] })] };
	assert.deepEqual(duplicateVideoTrackIds([sharp, blurred]), []);
});

test("an exact copy of a track is dropped, and the one with more footage stays", () => {
	const a = { id: "a", type: "video", clips: [clip("m1", 0), clip("m1", 5)] };
	const b = { id: "b", type: "video", clips: [clip("m1", 5), clip("m1", 0)] };
	const ids = duplicateVideoTrackIds([a, b]);
	assert.equal(ids.length, 1);
	assert.ok(ids[0] === "a" || ids[0] === "b");
	const longer = { id: "long", type: "video", clips: [clip("m1", 0), clip("m1", 5), clip("m1", 10)] };
	const shorter = { id: "short", type: "video", clips: [clip("m1", 0)] };
	assert.deepEqual(duplicateVideoTrackIds([shorter, longer]), []);
});

test("an empty video track beside footage is dropped; a lone track never is", () => {
	const full = { id: "full", type: "video", clips: [clip("m1", 0)] };
	const empty = { id: "empty", type: "video", clips: [] };
	assert.deepEqual(duplicateVideoTrackIds([empty, full]), ["empty"]);
	assert.deepEqual(duplicateVideoTrackIds([full]), []);
	assert.deepEqual(duplicateVideoTrackIds([full, { id: "aud", type: "audio", clips: [clip("m1", 0)] }]), []);
});
