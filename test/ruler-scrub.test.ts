/**
 * A press on the time ruler moves the playhead at once. It moved once the frame under it was drawn, and a
 * quick click ends the scrub before that while a frame is still loading, the first one above all: the click
 * was lost. The real bridge and stores, with a player whose frames arrive when the test says.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { PlaybackBridge } from "../packages/actioneditor-editor/bridges/playback-bridge";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useTimelineStore } from "../packages/actioneditor-editor/stores/timeline-store";

let bridge: PlaybackBridge;
/** Draws the frame asked for at a second. */
let frames: Map<number, () => void>;
const playhead = () => useTimelineStore.getState().playheadPosition;
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
	frames = new Map();
	let scrubbing = false;
	const player = {
		setProject: () => {},
		addEventListener: () => {},
		removeEventListener: () => {},
		getIsScrubbing: () => scrubbing,
		startScrubbing: () => {
			scrubbing = true;
		},
		endScrubbing: () => {
			scrubbing = false;
		},
		scrubTo: (time: number) => new Promise<void>((draw) => frames.set(time, draw)),
	};
	useEngineStore.setState({ initialized: true, playbackController: player as never });
	useTimelineStore.getState().seekTo(0);
	bridge = new PlaybackBridge();
	await bridge.initialize();
});
afterEach(() => useEngineStore.setState({ initialized: false, playbackController: null }));

test("a click that ends before its frame is there leaves the playhead where it was made", async () => {
	bridge.startScrubbing();
	const drawn = bridge.scrubTo(12);
	bridge.endScrubbing();
	assert.equal(playhead(), 12);
	frames.get(12)?.();
	await drawn;
	assert.equal(playhead(), 12);
});

test("a drag ends where the pointer was last, whichever frame is drawn last", async () => {
	bridge.startScrubbing();
	void bridge.scrubTo(3);
	void bridge.scrubTo(4);
	frames.get(4)?.();
	await settled();
	frames.get(3)?.();
	await settled();
	bridge.endScrubbing();
	assert.equal(playhead(), 4);
});
