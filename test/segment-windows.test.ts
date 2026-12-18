import assert from "node:assert/strict";
import { test } from "node:test";
import {
	SEGMENT_FRAMES,
	segmentWindows,
	transcriptHits,
} from "../lib/source/vision/segments";

test("a short video gets a window a second, 8 frame times each", () => {
	const windows = segmentWindows(3);
	assert.equal(windows.length, 3);
	assert.equal(windows[0].t0, 0);
	assert.equal(windows[0].times.length, SEGMENT_FRAMES);
	assert.equal(windows[2].t1, 3);
	assert.equal(segmentWindows(0.5).length, 1);
});

test("windows run to 300 down to one a second, then every 4 s with no limit", () => {
	assert.equal(segmentWindows(40).length, 40);
	assert.equal(segmentWindows(300).length, 300);
	assert.equal(segmentWindows(600).length, 300);
	assert.equal(segmentWindows(1200).length, 300);
	const windows = segmentWindows(4324.28);
	assert.equal(windows.length, 1082);
	assert.equal(windows[1].t0, 4);
	assert.equal(windows.at(-1)?.t1, 4324.28);
	for (let i = 1; i < windows.length; i++) assert.ok(windows[i].t0 >= windows[i - 1].t1 - 0.05);
});

test("transcript hits use word timestamps and do not invent a cut", () => {
	const hits = transcriptHits(
		[
			{ text: "a", start: 1, end: 1.2 },
			{ text: "man", start: 1.2, end: 1.5 },
			{ text: "throwing", start: 10, end: 10.4 },
			{ text: "a", start: 10.4, end: 10.5 },
			{ text: "javelin", start: 10.5, end: 11 },
		],
		"throwing a javelin",
	);
	assert.equal(hits.length, 1);
	assert.equal(hits[0].t0, 10);
	assert.equal(hits[0].t1, 11);
});
