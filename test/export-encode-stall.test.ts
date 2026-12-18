/**
 * A video export must not be able to hang.
 *
 * The pipelined export path spans three layers that each wait on the one below:
 * the automation loop awaits the export generator, the generator awaits an ack
 * from the encode worker, and the worker awaits MediaBunny's `videoSource.add`.
 * MediaBunny parks on the WebCodecs encoder's `dequeue` event and only re-throws
 * a recorded encoder error from the *next* `add()`, so an encoder that dies
 * mid-export leaves every one of those waits pending forever. Exports died on
 * the automation layer's 120s stall watchdog at whatever percentage the encoder
 * happened to fail at, and blamed a GPU device loss that had not happened.
 *
 * These tests pin the invariants that keep a dead encoder from becoming a hang:
 * every wait is bounded, a reported error wakes whoever is parked, and the
 * bounds are ordered so the layer that knows the real cause reports first.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const WORKER = read("packages/actioneditor-core/src/export/export-worker.ts");
const ENGINE = read("packages/actioneditor-core/src/export/export-engine.ts");
const AUTOMATION = read("lib/editor/automation.ts");
const UPSCALE = read(
	"packages/actioneditor-core/src/video/upscaling/upscaling-engine.ts",
);
const VIDEO_ENGINE = read("packages/actioneditor-core/src/video/video-engine.ts");
const WATCHDOG = read("packages/actioneditor-core/src/export/stall-watchdog.ts");
const TOOLBAR = read("packages/actioneditor-editor/editor/Toolbar.tsx");

/** Pull a `const NAME = 12_345;` style millisecond budget out of a source file. */
function constMs(source: string, name: string): number {
	const m = new RegExp(`${name}\\s*=\\s*([0-9_]+)`).exec(source);
	assert.ok(m, `${name} should be declared as a numeric constant`);
	return Number(m?.[1].replace(/_/g, ""));
}

/** FINALIZE_TIMEOUT_MS is derived from the shared budget rather than literal. */
function finalizeTimeoutMs(): number {
	return (
		constMs(WATCHDOG, "EXPORT_STALL_TIMEOUT_MS") -
		constMs(ENGINE, "STALL_BUDGET_MARGIN_MS")
	);
}

test("the worker bounds each frame's encode instead of awaiting it bare", () => {
	assert.ok(
		!/await videoSource\.add\(/.test(WORKER),
		"a bare await on videoSource.add() never settles once the encoder stops " +
			"dequeueing — it must go through the bounded hand-off.",
	);
	assert.match(
		WORKER,
		/addBounded\(\s*videoSource\.add\(/,
		"frames should use the shared bounded helper",
	);
	assert.match(
		WORKER,
		/Promise\.race\(\[work, stalled\]\)/,
		"the bounded helper must actually race the hand-off against a stall timer",
	);
	assert.ok(
		constMs(WORKER, "ENCODE_FRAME_TIMEOUT_MS") > 0,
		"the per-frame encode ceiling must be a positive duration",
	);
});

test("a wedged encode reports the encoder's own error when it has one", () => {
	assert.match(
		WORKER,
		/checkForEncoderError/,
		"MediaBunny records a WebCodecs error without throwing it; the stall " +
			"path should read it so the failure names a real cause.",
	);
	assert.match(
		WORKER,
		/type:\s*"error"/,
		"a stalled frame must be reported to the main thread",
	);
});

test("the encoder gets CPU frames the page read back, not GPU textures", () => {
	// On the headless worker boxes (Chrome, ANGLE on Vulkan) every readback of
	// a texture-backed VideoFrame, the encoder's own or a copyTo, leaks the
	// whole frame in VRAM until the card is full, so the page reads each
	// frame back itself through a 2D canvas, which stays flat, and ships the
	// pixels.
	assert.match(
		ENGINE,
		/pixels = readBackFrame\(frameImage\)/,
		"each rendered frame must be read back on the page before it is posted",
	);
	const helper = /function readBackFrame\([\s\S]*?\n\}/.exec(ENGINE)?.[0] ?? "";
	assert.ok(
		/getImageData\(/.test(helper) && !/copyTo\(/.test(helper) && !/new VideoFrame\(/.test(helper),
		"the page readback must go through canvas getImageData, never VideoFrame.copyTo " +
			"(copyTo leaks a frame of VRAM per call on the Vulkan worker boxes, 2026-11-04)",
	);
	assert.match(
		ENGINE,
		/type: "addFrame",\s*pixels,/,
		"the read-back pixels are what the worker receives",
	);
	assert.match(
		ENGINE,
		/\[pixels\.data\]/,
		"the pixel buffer is transferred, not copied, to the worker",
	);
	assert.match(
		WORKER,
		/new VideoFrame\(pixels\.data, \{/,
		"the worker rebuilds a CPU-backed VideoFrame from the pixels",
	);
	// A readback that fails on the worker boxes means the GPU process went
	// away: the next render reads back, but black. So a failed readback ends
	// the attempt (no retries) and the ladder retries smaller; the retry
	// machinery stays, reported with the result, for when a retry can be
	// made to produce a real frame again.
	assert.equal(
		constMs(ENGINE, "FRAME_READBACK_RETRIES"),
		0,
		"re-rendering after a failed readback produced black frames (job 7bbeed8f, 2026-11-04); " +
			"do not turn retries back on without checking the retried frames' content",
	);
	assert.match(
		ENGINE,
		/frameImage = await renderForExport\(time\);\s*\}\s*\}/,
		"the retry renders the frame again before reading it back",
	);
	assert.match(
		ENGINE,
		/readbackRetries, readbackRetryLog/,
		"retries ride on the export stats so the job result can say so",
	);
	assert.match(
		AUTOMATION,
		/readbackRetries, readbackRetryLog/,
		"the automation layer must pass the retry count through",
	);
});

test("a failed frame stops the worker's queue rather than churning", () => {
	assert.match(
		WORKER,
		/while \(frameQueue\.length > 0 && !cancelled && !failed\)/,
		"the drain loop must stop once a frame has failed",
	);
	assert.ok(
		/if \(failed\) return;/.test(WORKER),
		"finalize() must not mux a truncated file on top of a reported failure",
	);
});

test("the engine wakes parked waiters on every worker message, errors included", () => {
	assert.ok(
		!/if \(msg\.type === "ready" \|\| msg\.type === "frameProcessed" \|\| msg\.type === "complete"\)/.test(
			ENGINE,
		),
		"waking waiters only on success messages is the regression: an encode " +
			"error left the frame loop parked on a frame the worker had abandoned.",
	);
	assert.match(
		ENGINE,
		/worker\.onerror\s*=/,
		"a worker that dies outright sends no message, so onerror must fail the export",
	);
});

test("every engine-side wait on the worker carries a timeout", () => {
	const waits = ENGINE.match(/await waitUntil\(/g) ?? [];
	assert.ok(
		waits.length >= 3,
		"expected the init, frame-ack and finalize waits",
	);
	assert.match(
		ENGINE,
		/const waitUntil = \([\s\S]{0,120}timeoutMs: number\)/,
		"waitUntil must require an explicit timeout rather than waiting forever",
	);
	for (const name of ["WORKER_INIT_TIMEOUT_MS", "FRAME_ACK_TIMEOUT_MS"]) {
		assert.ok(constMs(ENGINE, name) > 0, `${name} must be a positive duration`);
	}
	assert.ok(
		finalizeTimeoutMs() > 0,
		"FINALIZE_TIMEOUT_MS must be a positive duration",
	);
});

test("engine timeouts fire before the outer stall watchdog", () => {
	// The outer net cannot see which await hung, so it can only report that
	// nothing progressed. Keeping the engine's bounds strictly lower means the
	// specific step that stopped responding is what surfaces to the caller.
	const stall = constMs(WATCHDOG, "EXPORT_STALL_TIMEOUT_MS");
	for (const name of ["WORKER_INIT_TIMEOUT_MS", "FRAME_ACK_TIMEOUT_MS"]) {
		assert.ok(
			constMs(ENGINE, name) < stall,
			`${name} must be below EXPORT_STALL_TIMEOUT_MS (${stall}ms) so the ` +
				"engine reports the failing step before the outer net fires",
		);
	}
	// The finalize wait sat closest to the limit, so it is derived rather than
	// hand-maintained and cannot drift above the budget.
	assert.match(
		ENGINE,
		/FINALIZE_TIMEOUT_MS =\s*EXPORT_STALL_TIMEOUT_MS - STALL_BUDGET_MARGIN_MS/,
		"FINALIZE_TIMEOUT_MS should be derived from the shared stall budget",
	);
	assert.ok(
		finalizeTimeoutMs() < stall,
		"the finalize wait needs real headroom to report before the outer net",
	);
	assert.ok(
		constMs(WORKER, "ENCODE_FRAME_TIMEOUT_MS") <
			constMs(ENGINE, "FRAME_ACK_TIMEOUT_MS"),
		"the worker knows which frame wedged, so its own ceiling must trip first",
	);
});

test("one stall budget is shared by the editor and automated paths", () => {
	// Two copies of this number would drift, and the engine's ceilings are
	// ordered against it, so it lives in actioneditor-core and both callers import.
	assert.ok(
		!/const EXPORT_STALL_TIMEOUT_MS\s*=/.test(AUTOMATION),
		"the automation path must not keep its own copy of the stall budget",
	);
	assert.match(
		WATCHDOG,
		/export const EXPORT_STALL_TIMEOUT_MS = [0-9_]+;/,
		"the shared budget should be declared (and exported) in one place",
	);
	assert.match(
		AUTOMATION,
		/stepWithStallWatchdog/,
		"the automated path should use the shared watchdog",
	);
});

test("the editor's export loops are watchdogged, not just the automated one", () => {
	// Toolbar had no stall net at all: a step that never settled left the UI on
	// "rendering..." forever with no way out but a page reload.
	assert.ok(
		!/const \{ value, done \} = await generator\.next\(\);/.test(TOOLBAR),
		"no Toolbar drain loop may await generator.next() unguarded",
	);
	const guarded = TOOLBAR.match(/await stepWithStallWatchdog\(/g) ?? [];
	assert.ok(
		guarded.length >= 2,
		`both Toolbar drain loops (video and the shared gif/audio/sequence one) ` +
			`must be guarded; found ${guarded.length}`,
	);
});

test("a failed editor export reclaims the encode worker", () => {
	assert.match(
		TOOLBAR,
		/catch \(error\) \{[\s\S]{0,400}getExportEngine\(\)\.cancel\(\)/,
		"a stalled export leaves the engine parked on a worker that will never " +
			"reply; without cancelling, the wedged encoder survives into the retry",
	);
});

test("the stall watchdog no longer claims the GPU device was lost", () => {
	const guess = /the GPU device was likely lost/.test(AUTOMATION);
	assert.ok(
		!guess,
		"the watchdog only observes silence; asserting a device loss sent every " +
			"encoder wedge down the GPU fallback ladder and misdirected diagnosis.",
	);
});

test("the automation loop reads the frame counter the engine actually yields", () => {
	assert.ok(
		/progress\.currentFrame/.test(AUTOMATION),
		"ExportProgress exposes `currentFrame`; reading `framesRendered` left " +
			"the reported count stuck at zero.",
	);
});

test("muxed chunks are serialized and flushed before the file handle closes", () => {
	assert.ok(
		!/void writableStream\s*\n?\s*\.seek\(/.test(ENGINE),
		"fire-and-forget seek+write lets one chunk's write land at another's " +
			"seek position, and can close the handle mid-write",
	);
	assert.match(
		ENGINE,
		/await diskWrites;/,
		"pending writes must be awaited before writableStream.close()",
	);
	const flushAt = ENGINE.indexOf("await diskWrites;");
	const closeAt = ENGINE.indexOf("await writableStream.close();", flushAt);
	assert.ok(
		flushAt > 0 && closeAt > flushAt,
		"the flush must come before the close, not after",
	);
});

test("cancelling an export tears down the encode worker", () => {
	const cancel = /cancel\(\): void \{([\s\S]*?)\n {2}\}/.exec(ENGINE);
	assert.ok(cancel, "ExportEngine.cancel() should exist");
	assert.match(
		cancel?.[1] ?? "",
		/terminateWorker\(\)/,
		"the abort flag is only read between frames, so it cannot free a loop " +
			"parked on a wedged encoder; the worker has to be terminated.",
	);
});

test("the encode worker touches no Window-only API", () => {
	// A worker has no Window. `new OfflineAudioContext(...)` in here threw
	// "OfflineAudioContext is not defined" and killed every export that had
	// audio, which the engine posts before the first frame is even encoded.
	// Matches *use* rather than the bare name, so a comment explaining why one of
	// these is avoided does not trip the test.
	const windowOnly =
		/new (?:Offline)?(?:webkit)?AudioContext\s*\(|new Image\s*\(|\b(?:document|window|localStorage|sessionStorage)\.[A-Za-z]/g;
	const found = WORKER.match(windowOnly) ?? [];
	assert.deepEqual(
		found,
		[],
		`export-worker.ts runs in a Worker, so it cannot use ${[...new Set(found)].join(", ")}`,
	);
});

test("audio samples are built from the planar data the main thread sends", () => {
	// The engine already rendered the timeline on the main thread and posted
	// Float32 planes; rebuilding an AudioBuffer in here needed a Window API
	// purely as a factory for one.
	assert.ok(
		!/AudioSample\.fromAudioBuffer\s*\(/.test(WORKER),
		"fromAudioBuffer needs an AudioBuffer, which a Worker cannot construct",
	);
	assert.match(
		WORKER,
		/new AudioSample\(\{[\s\S]{0,200}format:\s*"f32-planar"/,
		"audio should be constructed straight from the planar channel data",
	);
	assert.match(
		WORKER,
		/planar\.set\(\s*channels\[ch\]\.subarray\(/,
		"each channel's plane must be laid end to end for f32-planar",
	);
});

test("the audio encoder hand-off is bounded like the video one", () => {
	// AudioSampleSource parks on its own encoder's `dequeue` event, so it can
	// wedge the same way. Unbounded, it only surfaced when output.finalize()
	// tried to flush it, long after the frame loop had moved on.
	assert.ok(
		!/await audioSource\.add\(/.test(WORKER),
		"audio samples must go through the bounded hand-off, not a bare await",
	);
	assert.match(
		WORKER,
		/addBounded\(audioSource\.add\(/,
		"audio adds should use the shared bounded helper",
	);
});

test("the GPU upscale read-back cannot hang the per-frame loop", () => {
	assert.ok(
		!/await readBuffer\.mapAsync\(/.test(UPSCALE),
		"a bare mapAsync never settles on a lost device, and this read-back sits " +
			"inside the export's per-frame loop",
	);
	assert.ok(
		constMs(UPSCALE, "UPSCALE_READBACK_TIMEOUT_MS") > 0,
		"the upscale read-back needs a positive ceiling",
	);
	// The timeout is only useful because upscaleImageBitmap already degrades to
	// a Canvas2D resize, so a bad GPU costs sharpness rather than the export.
	assert.match(
		UPSCALE,
		/canvas2DFallback\(image, targetWidth, targetHeight\)/,
		"a failed GPU upscale must fall back to the Canvas2D resize",
	);
});

test("a failed upscale releases its textures instead of leaking per frame", () => {
	assert.match(
		UPSCALE,
		/\} finally \{[\s\S]{0,320}inputTexture\.destroy\(\)[\s\S]{0,200}releaseTexture\(resultTexture\)/,
		"both textures must be reclaimed on the failure path too, or an " +
			"unhealthy device leaks a pair for every frame of the export",
	);
});

test("MediaBunny decode is bounded and degrades through the existing ladder", () => {
	assert.ok(
		constMs(VIDEO_ENGINE, "MEDIABUNNY_DECODE_TIMEOUT_MS") > 0,
		"WebCodecs decode needs a ceiling; getCanvas has no timeout of its own",
	);
	assert.match(
		VIDEO_ENGINE,
		/withDecodeDeadline\(\s*exportDecoder\.getFrame\(time\)/,
		"the export decoder's getFrame must be bounded",
	);
	assert.match(
		VIDEO_ENGINE,
		/withDecodeDeadline\(\s*mediaEngine\.getFrameAtTime\(/,
		"the getFrameAtTime path must be bounded too",
	);
	// Resolving null rather than throwing is what routes a timed-out frame to
	// the HTMLVideoElement fallback and the decode-failure accounting.
	assert.match(
		VIDEO_ENGINE,
		/new Promise<null>\(\(resolve\) => \{[\s\S]{0,450}resolve\(null\)/,
		"a decode timeout should resolve null, not reject, so the frame falls " +
			"back instead of failing the export outright",
	);
});

test("a wedged decoder is latched rather than re-tried every frame", () => {
	assert.match(
		VIDEO_ENGINE,
		/if \(this\.mediabunnyDecodeWedged\) return null;/,
		"once the decoder has blown its deadline, later frames must skip it " +
			"instead of spending the full deadline again on each one",
	);
	assert.match(
		VIDEO_ENGINE,
		/beginExportDecodeTracking\(\): void \{[\s\S]{0,260}mediabunnyDecodeWedged = false/,
		"the latch must reset per export, or one bad export would force every " +
			"later one onto the slower decode path",
	);
});

test("the sequential fallback cannot restart over a partly muxed file", () => {
	assert.match(
		ENGINE,
		/pipelinedCommitted/,
		"a mid-export pipelined failure must not re-run the sequential path, " +
			"which starts from frame 0 and would write a second muxing pass",
	);
	assert.ok(
		/if \(this\.pipelinedCommitted\)/.test(ENGINE),
		"the fallback must be guarded on whether the worker's muxer had started",
	);
});
