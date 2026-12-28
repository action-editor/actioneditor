/**
 * Issue 4: template_render_video with outputQuality "4k" on a ~4-minute
 * timeline returned width 3840 / height 2160 / quality "4k" for a file that
 * was 1920×1080. The export engine holds anything over two minutes to 1080p30
 * (export-size.ts) and the tool reported its request. renderedVideoFields is
 * what template_render_video and editor_export_video now return: the file's
 * own numbers, and when they are not what was asked, `capped`, `cappedFrom`
 * and `cappedReason` (or `downgraded` after a failed encode), plus a sentence.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { LONG_VIDEO_CAP_REASON } from "../packages/actioneditor-core/src/export/export-size";
import {
	type RenderedVideoSource,
	renderedVideoFields,
} from "../lib/render/video-fields";

/** A 237.8 s "4k" render as exportWithFallback returns it after the fix. */
function longFourK(overrides: Partial<RenderedVideoSource> = {}): RenderedVideoSource {
	return {
		effectiveWidth: 1920,
		effectiveHeight: 1080,
		effectiveFrameRate: 30,
		requested: { width: 3840, height: 2160, frameRate: 30 },
		capped: true,
		capReasons: [LONG_VIDEO_CAP_REASON],
		scale: 1,
		attempts: [],
		videoDurationSec: 237.8,
		written: {
			width: 1920,
			height: 1080,
			frameRate: 30,
			durationSec: 237.8,
			fileDurationSec: 237.8,
		},
		audioEdit: {
			codec: "aac",
			delaySamples: 2112,
			sampleRate: 48000,
			delaySource: "measured",
			durationSec: 237.8,
		},
		...overrides,
	};
}

test("a capped 4K render reports the 1080p file it wrote, and why", () => {
	const fields = renderedVideoFields(longFourK(), { requestedQuality: "4k" });
	assert.equal(fields.width, 1920);
	assert.equal(fields.height, 1080);
	assert.equal(fields.frameRate, 30);
	assert.equal(fields.quality, "1080p", "not the requested 4k");
	assert.equal(fields.requestedQuality, "4k");
	assert.equal(fields.durationSec, 237.8);
	assert.equal(fields.measuredFrom, "file");
	assert.equal(fields.capped, true);
	assert.equal(fields.cappedFrom, "4k");
	assert.equal(fields.cappedReason, LONG_VIDEO_CAP_REASON);
	assert.equal(fields.requestedWidth, 3840);
	assert.equal(fields.requestedHeight, 2160);
	assert.equal(fields.requestedFrameRate, 30);
	assert.equal(
		fields.notice,
		"Exported at 1920×1080 · 30 fps, not the 3840×2160 · 30 fps you chose: videos over 2 minutes export at up to 1080p30.",
	);
	assert.equal(fields.downgraded, undefined);
	assert.equal(fields.durationNote, undefined, "the edit list ended the audio with the picture");
	assert.equal(fields.fileDurationSec, undefined);
});

test("the file's own numbers win over the encoder's account", () => {
	// Whatever the engine believed it wrote, the file read back is the answer.
	const fields = renderedVideoFields(
		longFourK({
			written: {
				width: 1280,
				height: 720,
				frameRate: 25,
				durationSec: 237.84,
				fileDurationSec: 237.84,
			},
		}),
		{ requestedQuality: "4k" },
	);
	assert.deepEqual([fields.width, fields.height, fields.frameRate], [1280, 720, 25]);
	assert.equal(fields.quality, "720p");
	assert.equal(fields.durationSec, 237.84);
});

test("explicit pixels are named as pixels when capped", () => {
	const fields = renderedVideoFields(longFourK(), { requestedQuality: null });
	assert.equal(fields.cappedFrom, "3840x2160");
	assert.equal(fields.requestedQuality, undefined);
	// project / auto keep the canvas, so they are not a size either.
	assert.equal(
		renderedVideoFields(longFourK(), { requestedQuality: "project" }).cappedFrom,
		"3840x2160",
	);
});

test("when the file cannot be read, the encoder's numbers are used and labelled", () => {
	const fields = renderedVideoFields(longFourK({ written: null }), { requestedQuality: "4k" });
	assert.equal(fields.measuredFrom, "encoder");
	assert.deepEqual([fields.width, fields.height, fields.frameRate], [1920, 1080, 30]);
	assert.equal(fields.durationSec, 237.8);
	assert.equal(fields.capped, true);
});

test("a render as asked carries no cap fields and no notice", () => {
	const fields = renderedVideoFields(
		longFourK({
			effectiveWidth: 3840,
			effectiveHeight: 2160,
			requested: { width: 3840, height: 2160, frameRate: 30 },
			capped: false,
			capReasons: [],
			videoDurationSec: 60,
			written: {
				width: 3840,
				height: 2160,
				frameRate: 30,
				durationSec: 60,
				fileDurationSec: 60,
			},
		}),
		{ requestedQuality: "4k" },
	);
	assert.equal(fields.quality, "4k");
	for (const key of [
		"capped",
		"cappedFrom",
		"cappedReason",
		"requestedWidth",
		"notice",
		"downgraded",
		"durationNote",
	] as const) {
		assert.equal(fields[key], undefined, key);
	}
});

test("a step down after a failed encode is a downgrade, not a cap", () => {
	const attempts = [
		{
			strategy: "gpu@1.00",
			width: 1920,
			height: 1080,
			cause: "encoder" as const,
			error: "EncodingError",
			ms: 1200,
		},
	];
	const fields = renderedVideoFields(
		longFourK({
			effectiveWidth: 1440,
			effectiveHeight: 810,
			requested: { width: 1920, height: 1080, frameRate: 30 },
			capped: false,
			capReasons: [],
			scale: 0.75,
			attempts,
			videoDurationSec: 30,
			written: { width: 1440, height: 810, frameRate: 30, durationSec: 30, fileDurationSec: 30 },
		}),
		{ requestedQuality: "1080p" },
	);
	assert.equal(fields.capped, undefined);
	assert.equal(fields.downgraded, true);
	assert.equal(fields.scale, 0.75);
	assert.deepEqual(fields.attempts, attempts);
	assert.match(fields.notice ?? "", /^Exported at 1440×810 · 30 fps, not the 1920×1080 · 30 fps you chose: the larger size was too much/);
});

test("a machine that starts smaller is a downgrade too, and no failure is claimed", () => {
	const fields = renderedVideoFields(
		longFourK({
			effectiveWidth: 1268,
			effectiveHeight: 712,
			requested: { width: 1920, height: 1080, frameRate: 30 },
			capped: false,
			capReasons: [],
			scale: 0.66,
			videoDurationSec: 30,
			written: { width: 1268, height: 712, frameRate: 30, durationSec: 30, fileDurationSec: 30 },
		}),
		{ requestedQuality: "1080p" },
	);
	assert.equal(fields.downgraded, true);
	assert.deepEqual(fields.attempts, []);
	assert.equal(
		fields.notice,
		"Exported at 1268×712 · 30 fps, not the 1920×1080 · 30 fps you chose: the larger size was too much for the machine, so it was stepped down.",
	);
});

test("capped and stepped down: both reasons are given", () => {
	const fields = renderedVideoFields(
		longFourK({
			effectiveWidth: 1440,
			effectiveHeight: 810,
			scale: 0.75,
			written: { width: 1440, height: 810, frameRate: 30, durationSec: 237.8, fileDurationSec: 237.8 },
		}),
		{ requestedQuality: "4k" },
	);
	assert.equal(fields.capped, true);
	assert.equal(fields.downgraded, true);
	assert.match(fields.notice ?? "", /videos over 2 minutes export at up to 1080p30; the larger size was too much/);
});

test("audio that runs past the picture is reported with its real length (S4)", () => {
	// WebM has no edit list: the file is as long as its Opus audio.
	const webm = renderedVideoFields(
		longFourK({
			audioEdit: undefined,
			videoDurationSec: 10.4,
			written: { width: 1920, height: 1080, frameRate: 30, durationSec: 10.4, fileDurationSec: 10.42 },
		}),
	);
	assert.equal(webm.durationSec, 10.4, "durationSec is the picture's");
	assert.equal(webm.fileDurationSec, 10.42);
	assert.equal(
		webm.durationNote,
		"The audio runs 0.020 s past the picture (WebM has no edit list to end it). Trim the audio to durationSec when joining parts.",
	);

	// An MP4 the edit list could not be added to says why.
	const skipped = renderedVideoFields(
		longFourK({
			audioEdit: { skipped: "the audio track already has an edit list" },
			videoDurationSec: 10.4,
			written: { width: 1920, height: 1080, frameRate: 30, durationSec: 10.4, fileDurationSec: 10.472 },
		}),
	);
	assert.equal(skipped.fileDurationSec, 10.472);
	assert.match(skipped.durationNote ?? "", /0\.072 s past the picture \(the audio track already has an edit list\)/);

	// An edit list whose AAC delay was not measured ends the audio, but the
	// priming may still play first: said, without a fileDurationSec.
	const unknown = renderedVideoFields(
		longFourK({
			audioEdit: {
				codec: "aac",
				delaySamples: 0,
				sampleRate: 48000,
				delaySource: "unknown",
				durationSec: 237.8,
			},
		}),
	);
	assert.match(unknown.durationNote ?? "", /could not be measured/);
	assert.equal(unknown.fileDurationSec, undefined);

	// A file whose audio ends with the picture has nothing to say.
	const exact = renderedVideoFields(longFourK({ audioEdit: undefined }));
	assert.equal(exact.durationNote, undefined);
});

test("a fast export reports what was copied, and a refused one says why", () => {
	// An hour of 4K footage asked for at 1080p with fastExport "source": the
	// file is the footage's size, uncapped, and most of it was never encoded.
	const copied = renderedVideoFields(
		longFourK({
			effectiveWidth: 3840,
			effectiveHeight: 2160,
			effectiveFrameRate: 24,
			requested: { width: 1920, height: 1080, frameRate: 30 },
			capped: false,
			capReasons: [],
			videoDurationSec: 3600,
			written: { width: 3840, height: 2160, frameRate: 24, durationSec: 3600, fileDurationSec: 3600 },
			output: {
				width: 3840,
				height: 2160,
				frameRate: 24,
				totalFrames: 86400,
				durationSec: 3600,
				codec: "h264",
				format: "mp4",
				bitrateKbps: 24000,
				capped: false,
				capReasons: [],
				requested: { width: 1920, height: 1080, frameRate: 30, codec: "h264", format: "mp4", bitrateKbps: 12000 },
				copyJoin: { copiedSec: 3588.25, renderedSec: 11.75, joins: 2 },
			},
		}),
		{ requestedQuality: "1080p" },
	);
	assert.deepEqual(copied.fastExport, { copiedSec: 3588.25, encodedSec: 11.75, joins: 2 });
	assert.equal(copied.fastExportSkipped, undefined);
	assert.equal(copied.capped, undefined);
	assert.equal(copied.width, 3840);
	assert.match(copied.notice ?? "", /fast export keeps the source video's size and frame rate/);

	// Refused: the normal export's fields, plus the reason.
	const refused = renderedVideoFields(
		longFourK({ copyJoinSkipped: "Less than half of the timeline can be copied." }),
		{ requestedQuality: "4k" },
	);
	assert.equal(refused.fastExport, undefined);
	assert.equal(refused.fastExportSkipped, "Less than half of the timeline can be copied.");
	assert.equal(refused.capped, true);
});
