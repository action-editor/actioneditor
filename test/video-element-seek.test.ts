/**
 * The export's video-element decode path: one seek per output frame, and the
 * picture waited for (packages/actioneditor-core/src/video/video-element-seek.ts).
 *
 * Run: tsx test/video-element-seek.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	FRAME_MISS_LIMIT,
	parkVideoOn,
	type SeekableVideo,
	type VideoSeekState,
	INSIDE_FRAME_S,
	seekMoment,
} from "../packages/actioneditor-core/src/video/video-element-seek";

const TIMINGS = { seekTimeoutMs: 60, frameWaitMs: 30 };

/**
 * A stand-in for a video element showing a 25 frames a second file. `seekMs`
 * is how long a seek takes; the picture arrives `frameMs` after `seeked`
 * (null: this browser never reports pictures).
 */
function fakeVideo(opts: { seekMs?: number; frameMs?: number | null; noFrameCallback?: boolean; stuck?: boolean } = {}) {
	const listeners = new Set<() => void>();
	let frameCallback: (() => void) | null = null;
	const video = {
		readyState: 4,
		seeks: 0,
		/** The source frame a draw would read now. */
		shown: 0,
		_time: 0,
		get currentTime() {
			return this._time;
		},
		set currentTime(t: number) {
			this.seeks++;
			if (opts.stuck) return;
			setTimeout(() => {
				this._time = t;
				for (const l of [...listeners]) l();
				const present = () => {
					this.shown = Math.floor(t * 25 + 1e-6);
					const cb = frameCallback;
					frameCallback = null;
					cb?.();
				};
				if (opts.frameMs === null) this.shown = Math.floor(t * 25 + 1e-6);
				else setTimeout(present, opts.frameMs ?? 0);
			}, opts.seekMs ?? 0);
		},
		addEventListener(_type: "seeked", l: () => void) {
			listeners.add(l);
		},
		removeEventListener(_type: "seeked", l: () => void) {
			listeners.delete(l);
		},
		listenerCount: () => listeners.size,
	};
	if (!opts.noFrameCallback) {
		Object.assign(video, {
			requestVideoFrameCallback(cb: () => void) {
				frameCallback = cb;
				return 1;
			},
			cancelVideoFrameCallback() {
				frameCallback = null;
			},
		});
	}
	return video as typeof video & SeekableVideo;
}

test("every output frame gets its own seek: a 25 a second source keeps 25 pictures a second at 30", async () => {
	const video = fakeVideo();
	const state: VideoSeekState = { frameMisses: 0 };
	const shown: number[] = [];
	for (let f = 0; f < 60; f++) {
		assert.equal(await parkVideoOn(video, 5 + f / 30, state, TIMINGS), "ok");
		shown.push(video.shown);
	}
	// Two seconds of output: 50 source frames, not the 30 that seeking every other frame gave.
	assert.equal(new Set(shown).size, 50);
	assert.equal(video.seeks, 60);
});

test("asking for the moment the element is already on does not seek", async () => {
	const video = fakeVideo();
	const state: VideoSeekState = { frameMisses: 0 };
	await parkVideoOn(video, 2, state, TIMINGS);
	await parkVideoOn(video, 2, state, TIMINGS);
	assert.equal(video.seeks, 1);
});

test("a picture that arrives after seeked is waited for", async () => {
	const video = fakeVideo({ frameMs: 10 });
	const state: VideoSeekState = { frameMisses: 0 };
	await parkVideoOn(video, 1, state, TIMINGS);
	assert.equal(await parkVideoOn(video, 1 + 1 / 25, state, TIMINGS), "ok");
	// Without the wait a draw here would still read frame 25.
	assert.equal(video.shown, 26);
	assert.equal(state.frameMisses, 0);
});

test("a page that is never told about pictures stops waiting for them", async () => {
	const video = fakeVideo({ frameMs: null });
	const state: VideoSeekState = { frameMisses: 0 };
	for (let f = 0; f < FRAME_MISS_LIMIT; f++) await parkVideoOn(video, 1 + f / 30, state, TIMINGS);
	assert.equal(state.frameMisses, FRAME_MISS_LIMIT);
	const before = performance.now();
	for (let f = 0; f < 20; f++) assert.equal(await parkVideoOn(video, 2 + f / 30, state, TIMINGS), "ok");
	assert.ok(performance.now() - before < 20 * TIMINGS.frameWaitMs, "still waiting on every seek");
});

test("a browser with no picture callback seeks and returns", async () => {
	const video = fakeVideo({ noFrameCallback: true, frameMs: null });
	const state: VideoSeekState = { frameMisses: 0 };
	assert.equal(await parkVideoOn(video, 3, state, TIMINGS), "ok");
	assert.equal(state.frameMisses, 0);
});

test("a seek that never reports, lands elsewhere or has no picture is a failure, and leaves no listener", async () => {
	const stuck = fakeVideo({ stuck: true });
	assert.equal(await parkVideoOn(stuck, 9, { frameMisses: 0 }, TIMINGS), "timeout");
	assert.equal(stuck.listenerCount(), 0);

	const wrong = fakeVideo();
	const set = Object.getOwnPropertyDescriptor(wrong, "currentTime")?.set;
	Object.defineProperty(wrong, "currentTime", {
		get() {
			return wrong._time;
		},
		// The element clamps to the end of a 4 s file.
		set(t: number) {
			set?.call(wrong, Math.min(t, 4));
		},
	});
	assert.equal(await parkVideoOn(wrong, 9, { frameMisses: 0 }, TIMINGS), "wrong-time");

	const empty = fakeVideo();
	empty.readyState = 1;
	assert.equal(await parkVideoOn(empty, 1, { frameMisses: 0 }, TIMINGS), "no-data");
});

test("a seek aims just inside the frame, and never past the end of the file", () => {
	// A 30 frames a second file read 30 times a second: every moment asked for is where a frame starts.
	for (let frame = 1; frame <= 90; frame++) {
		const start = frame / 30;
		const aim = seekMoment(start, 47.2);
		assert.ok(aim > start && aim < start + 1 / 240, `frame ${frame} aims inside itself`);
	}
	assert.equal(seekMoment(2, 10), 2 + INSIDE_FRAME_S);
	assert.equal(seekMoment(10, 10), 10);
	assert.equal(seekMoment(9.999, 10), 10);
	// A clip that goes on after its file has ended holds the last picture: a browser stops at the end.
	assert.equal(seekMoment(12, 10), 10);
	// A file that has not reported its length yet.
	assert.equal(seekMoment(2, Number.NaN), 2 + INSIDE_FRAME_S);
});
