/**
 * resolveExportDimensions — the one place export pixels are decided.
 *
 * The bug this guards against: MCP still tools used to leave the unset axis at
 * the project size, so `width: 1000` on a 16:9 project produced a squashed
 * 1000x1080. One axis now implies the other.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyVideoExportCaps,
	bitrateForCappedExport,
	EXPORT_QUALITY_IDS,
	exportFrameCount,
	formatDimensions,
	formatVideoSize,
	frameRatesDiffer,
	fullQualityBitrateKbps,
	LONG_VIDEO_CAP_REASON,
	partnerDimension,
	planVideoExportCap,
	qualityIdForSize,
	resolveExportDimensions,
	videoExportCaps,
	videoReducedNotice,
} from "../packages/actioneditor-core/src/export/export-size";
import { recommendedVideoBitrateKbps } from "../packages/actioneditor-core/src/device/encode-probe";
import { frameRateFromTimestamps } from "../lib/render/probe";

const LANDSCAPE = { projectWidth: 1920, projectHeight: 1080 };
const PORTRAIT = { projectWidth: 1080, projectHeight: 1920 };

test("no size args keeps the project canvas", () => {
	const r = resolveExportDimensions(LANDSCAPE);
	assert.equal(r.width, 1920);
	assert.equal(r.height, 1080);
	assert.equal(r.source, "project");
});

test("width alone scales height to the project aspect", () => {
	const r = resolveExportDimensions({ ...LANDSCAPE, width: 1000 });
	assert.equal(r.width, 1000);
	// 1000 / (16/9) = 562.5 -> 562 rounds even to 562
	assert.equal(r.height, 562);
	assert.equal(r.source, "width");
	assert.equal(r.height % 2, 0);
});

test("height alone scales width to the project aspect", () => {
	const r = resolveExportDimensions({ ...LANDSCAPE, height: 1000 });
	assert.equal(r.height, 1000);
	assert.equal(r.width, 1778);
	assert.equal(r.source, "height");
});

test("both axes are taken literally (aspect unlocked)", () => {
	const r = resolveExportDimensions({
		...LANDSCAPE,
		width: 1000,
		height: 1000,
	});
	assert.equal(r.width, 1000);
	assert.equal(r.height, 1000);
	assert.equal(r.source, "explicit");
});

test("quality is keyed on the short side for both orientations", () => {
	const land = resolveExportDimensions({ ...LANDSCAPE, quality: "4k" });
	assert.deepEqual([land.width, land.height], [3840, 2160]);
	assert.equal(land.source, "quality");

	const port = resolveExportDimensions({ ...PORTRAIT, quality: "4k" });
	assert.deepEqual([port.width, port.height], [2160, 3840]);
});

test("1440p is the ladder rung, not a 2K label", () => {
	const r = resolveExportDimensions({ ...LANDSCAPE, quality: "1440p" });
	assert.deepEqual([r.width, r.height], [2560, 1440]);
	assert.ok(EXPORT_QUALITY_IDS.includes("1440p"));
	assert.ok(!EXPORT_QUALITY_IDS.includes("2k" as never));
});

test("480p and 720p round to even pixels for encoders", () => {
	for (const quality of ["480p", "720p", "1080p", "1440p", "4k"]) {
		const r = resolveExportDimensions({
			projectWidth: 1080,
			projectHeight: 1350,
			quality,
		});
		assert.equal(r.width % 2, 0, `${quality} width`);
		assert.equal(r.height % 2, 0, `${quality} height`);
	}
});

test("explicit pixels beat a quality tier", () => {
	const r = resolveExportDimensions({
		...LANDSCAPE,
		quality: "4k",
		width: 1000,
	});
	assert.equal(r.width, 1000);
	assert.equal(r.height, 562);
});

test("project / auto / unknown quality all fall through to the canvas", () => {
	for (const quality of ["project", "auto", "banana", "", null, undefined]) {
		const r = resolveExportDimensions({ ...LANDSCAPE, quality });
		assert.deepEqual([r.width, r.height], [1920, 1080], String(quality));
		assert.equal(r.source, "project");
	}
});

test("stills may be odd-sized; video may not", () => {
	const still = resolveExportDimensions({
		...LANDSCAPE,
		width: 999,
		even: false,
	});
	assert.equal(still.width, 999);

	const video = resolveExportDimensions({ ...LANDSCAPE, width: 999 });
	assert.equal(video.width, 1000);
});

test("maxLongEdge clamps without changing the ratio", () => {
	const r = resolveExportDimensions({
		...LANDSCAPE,
		quality: "4k",
		maxLongEdge: 1920,
	});
	assert.deepEqual([r.width, r.height], [1920, 1080]);
});

test("garbage sizes fall back instead of producing 0 or NaN", () => {
	for (const bad of [0, -100, Number.NaN, null, undefined]) {
		const r = resolveExportDimensions({ ...LANDSCAPE, width: bad as never });
		assert.deepEqual([r.width, r.height], [1920, 1080], String(bad));
	}
	const noProject = resolveExportDimensions({
		projectWidth: 0,
		projectHeight: 0,
	});
	assert.deepEqual([noProject.width, noProject.height], [1920, 1080]);
});

test("partnerDimension drives the live 'other axis' field", () => {
	assert.equal(partnerDimension(1000, "width", 1920, 1080), 562);
	assert.equal(partnerDimension(1000, "height", 1920, 1080), 1778);
	assert.equal(partnerDimension("", "width", 1920, 1080), null);
	assert.equal(partnerDimension("abc", "width", 1920, 1080), null);
	assert.equal(partnerDimension(0, "width", 1920, 1080), null);
});

test("formatDimensions reads like the dialog label", () => {
	assert.equal(formatDimensions(1000, 562), "1000×562");
});

test("h264 on a short timeline is not capped", () => {
	const caps = videoExportCaps({ codec: "h264", durationSec: 60 });
	assert.deepEqual([caps.maxWidth, caps.maxHeight], [3840, 2160]);
	assert.equal(caps.maxFrameRate, Number.POSITIVE_INFINITY);
	assert.deepEqual(caps.reasons, []);

	const r = applyVideoExportCaps(3840, 2160, 60, caps);
	assert.equal(r.capped, false);
	assert.deepEqual([r.width, r.height, r.frameRate], [3840, 2160, 60]);
});

test("vp9, av1 and h265 are held to 1080p", () => {
	for (const codec of ["vp9", "av1", "h265"]) {
		const caps = videoExportCaps({ codec, durationSec: 30 });
		assert.deepEqual([caps.maxWidth, caps.maxHeight], [1920, 1080], codec);
		assert.ok(caps.reasons.length > 0, `${codec} explains itself`);
		// A 4K request comes back as 1080p with the ratio intact, which is what
		// the dialog now says up front instead of discovering it after an encode.
		const r = applyVideoExportCaps(3840, 2160, 30, caps);
		assert.deepEqual([r.width, r.height], [1920, 1080], codec);
		assert.equal(r.capped, true, codec);
	}
});

test("anything over two minutes drops to 1080p30 whatever the codec", () => {
	const caps = videoExportCaps({ codec: "h264", durationSec: 121 });
	assert.deepEqual([caps.maxWidth, caps.maxHeight], [1920, 1080]);
	assert.equal(caps.maxFrameRate, 30);

	const r = applyVideoExportCaps(3840, 2160, 60, caps);
	assert.deepEqual([r.width, r.height, r.frameRate], [1920, 1080, 30]);
	assert.equal(r.capped, true);

	// Exactly at the boundary is still the short-video path.
	assert.equal(videoExportCaps({ codec: "h264", durationSec: 120 }).maxWidth, 3840);
});

test("h264 on a short portrait timeline keeps 4K", () => {
	const caps = videoExportCaps({ codec: "h264", durationSec: 20 });
	// 9:16 4K is 2160×3840. The stored cap pair is landscape (3840×2160); the
	// long edge is what counts, so this must not be treated as over the ceiling.
	const r = applyVideoExportCaps(2160, 3840, 30, caps);
	assert.equal(r.capped, false);
	assert.deepEqual([r.width, r.height], [2160, 3840]);
});

test("capping preserves aspect ratio for a portrait canvas", () => {
	const caps = videoExportCaps({ codec: "vp9", durationSec: 10 });
	// 2160×3840 portrait at a 1080p ceiling is 1080×1920, not a landscape box
	// that would squash the long edge down to 1080.
	const r = applyVideoExportCaps(2160, 3840, 30, caps);
	assert.deepEqual([r.width, r.height], [1080, 1920]);
	assert.equal(r.capped, true);
	assert.ok(
		Math.abs(r.width / r.height - 2160 / 3840) < 0.01,
		`ratio preserved, got ${r.width}x${r.height}`,
	);
	assert.equal(r.width % 2, 0);
	assert.equal(r.height % 2, 0);
});

test("a size already under the ceiling is left exactly alone", () => {
	const caps = videoExportCaps({ codec: "vp9", durationSec: 300 });
	const r = applyVideoExportCaps(1280, 720, 24, caps);
	assert.deepEqual([r.width, r.height, r.frameRate], [1280, 720, 24]);
	assert.equal(r.capped, false);
});

// Issue 4: template_render_video with outputQuality "4k" on a ~4-minute
// timeline reported 3840×2160 for a 1920×1080 file. The plan is what the
// engine writes, so a tool or the dialog that plans first reports the file.

test("a 4-minute 4K render plans as 1080p30 and says why", () => {
	const plan = planVideoExportCap({
		width: 3840,
		height: 2160,
		frameRate: 60,
		codec: "h264",
		durationSec: 237.8,
	});
	assert.deepEqual([plan.width, plan.height, plan.frameRate], [1920, 1080, 30]);
	assert.equal(plan.capped, true);
	assert.equal(plan.sizeCapped, true);
	assert.equal(plan.frameRateCapped, true);
	assert.deepEqual(plan.reasons, [LONG_VIDEO_CAP_REASON]);
});

test("a 4-minute portrait 4K render plans as 1080×1920", () => {
	const plan = planVideoExportCap({
		width: 2160,
		height: 3840,
		frameRate: 30,
		codec: "h264",
		durationSec: 235.4,
	});
	assert.deepEqual([plan.width, plan.height, plan.frameRate], [1080, 1920, 30]);
	assert.equal(plan.frameRateCapped, false, "30 fps was already within the cap");
	assert.deepEqual(plan.reasons, [LONG_VIDEO_CAP_REASON]);
});

test("a long 1440p render is held to 1080p too", () => {
	const plan = planVideoExportCap({
		width: 2560,
		height: 1440,
		frameRate: 30,
		codec: "h264",
		durationSec: 600,
	});
	assert.deepEqual([plan.width, plan.height], [1920, 1080]);
	assert.equal(plan.capped, true);
});

test("the two-minute rule starts strictly after 120 s", () => {
	const at = (durationSec: number) =>
		planVideoExportCap({
			width: 3840,
			height: 2160,
			frameRate: 30,
			codec: "h264",
			durationSec,
		});
	assert.equal(at(120).capped, false, "exactly two minutes keeps 4K");
	assert.deepEqual([at(120).width, at(120).height], [3840, 2160]);
	assert.equal(at(120.001).capped, true);
	assert.deepEqual([at(120.001).width, at(120.001).height], [1920, 1080]);
});

test("a rule that changed nothing is not given as a reason", () => {
	// A 720p export of a long video was not capped; it must not say so.
	const long720 = planVideoExportCap({
		width: 1280,
		height: 720,
		frameRate: 30,
		codec: "h264",
		durationSec: 300,
	});
	assert.equal(long720.capped, false);
	assert.deepEqual(long720.reasons, []);
	// A long 1080p60 render keeps its pixels and loses only frames.
	const long60 = planVideoExportCap({
		width: 1920,
		height: 1080,
		frameRate: 60,
		codec: "h264",
		durationSec: 300,
	});
	assert.equal(long60.sizeCapped, false);
	assert.equal(long60.frameRateCapped, true);
	assert.equal(long60.frameRate, 30);
	assert.deepEqual(long60.reasons, [LONG_VIDEO_CAP_REASON]);
	// A short VP9 4K render names the codec, not the length.
	const vp9 = planVideoExportCap({
		width: 3840,
		height: 2160,
		frameRate: 30,
		codec: "vp9",
		durationSec: 30,
	});
	assert.deepEqual([vp9.width, vp9.height], [1920, 1080]);
	assert.deepEqual(vp9.reasons, ["VP9 encodes at up to 1080p"]);
});

test("frame counts are not padded by floating-point noise (S4)", () => {
	// A 3.3 s length summed from clips (1.1 × 3) is 3.3000000000000003, and
	// × 30 is 99.00000000000001: a plain ceil encoded a 100th frame.
	const summed = 1.1 * 3;
	assert.equal(summed * 30 > 99, true, "the noise this guards against is real");
	assert.equal(exportFrameCount(summed, 30), 99);
	assert.equal(exportFrameCount(3.3, 30), 99);
	assert.equal(exportFrameCount(10.4, 30), 312);
	assert.equal(exportFrameCount(237.8, 25), 5945);
	assert.equal(exportFrameCount(235.4, 30), 7062);
	// A real partial last frame is still kept.
	assert.equal(exportFrameCount(10.41, 30), 313);
	assert.equal(exportFrameCount(0, 30), 0);
	assert.equal(exportFrameCount(Number.NaN, 30), 0);
});

test("a capped export is given no less than the same request at the size written", () => {
	const fourK30 = { width: 3840, height: 2160, frameRate: 30 };
	const fourK60 = { width: 3840, height: 2160, frameRate: 60 };
	const hd30 = { width: 1920, height: 1080, frameRate: 30 };
	const hd60 = { width: 1920, height: 1080, frameRate: 60 };
	assert.equal(recommendedVideoBitrateKbps(1920, 1080, 30), 12442);
	const top = fullQualityBitrateKbps(hd30);
	assert.equal(top, 24884);

	// One-click (12 Mbps) and the dialog (15 Mbps by default, or what was typed)
	// give a 1080p export the same fixed rate, so a capped one keeps it.
	for (const asked of [3000, 12000, 15000, 20000, top]) {
		assert.equal(bitrateForCappedExport(asked, fourK30, hd30), asked, `${asked} from 4K30`);
		assert.equal(bitrateForCappedExport(asked, fourK60, hd30), asked, `${asked} from 4K60`);
	}
	// A rate chosen for 4K (a 4K preset's 50–65 Mbps) comes down to the top of
	// 1080p's range, not to its share of the pixels (12.5 and 8.1 Mbps).
	assert.equal(bitrateForCappedExport(50000, fourK30, hd30), top);
	assert.equal(bitrateForCappedExport(65000, fourK60, hd30), top);
	// A request with more bits per pixel than that keeps its own.
	assert.equal(bitrateForCappedExport(150000, fourK30, hd30), 37500);
	// H.265 at 4K60 under two minutes is written at 1080p60, whose range is twice as high.
	assert.equal(bitrateForCappedExport(65000, fourK60, hd60), fullQualityBitrateKbps(hd60));
	// Not capped: unchanged.
	assert.equal(bitrateForCappedExport(80000, hd30, hd30), 80000);

	// The MCP and generate renders plan the size before they price it
	// (exportWithFallback), so a capped 4K render is priced as 1080p30 is.
	for (const asked of [fourK30, fourK60]) {
		const plan = planVideoExportCap({ ...asked, codec: "h264", durationSec: 235.4 });
		assert.equal(
			recommendedVideoBitrateKbps(plan.width, plan.height, plan.frameRate),
			recommendedVideoBitrateKbps(1920, 1080, 30),
		);
	}
});

test("a capped preset is given at least what the presets give the size it writes", async () => {
	// export-presets reads saved custom presets from localStorage when it loads.
	const host = globalThis as { localStorage?: unknown };
	host.localStorage ??= { getItem: () => null, setItem: () => undefined };
	const { ALL_EXPORT_PRESETS } = await import("../packages/actioneditor-editor/services/export-presets");
	type Video = { width: number; height: number; frameRate: number; bitrate: number; codec: string };
	const video = ALL_EXPORT_PRESETS.flatMap((p) => {
		const s = p.settings as Partial<Video>;
		return typeof s.width === "number" &&
			typeof s.height === "number" &&
			typeof s.frameRate === "number" &&
			typeof s.bitrate === "number" &&
			typeof s.codec === "string"
			? [{ id: p.id, s: s as Video }]
			: [];
	});
	// What the engine writes for a preset on a four-minute timeline, and at what rate.
	const written = (s: Video) => {
		const plan = planVideoExportCap({
			width: s.width,
			height: s.height,
			frameRate: s.frameRate,
			codec: s.codec,
			durationSec: 240,
		});
		return { plan, bitrate: bitrateForCappedExport(s.bitrate, s, plan) };
	};
	let capped = 0;
	for (const { id, s } of video) {
		const out = written(s);
		if (!out.plan.capped) continue;
		capped++;
		assert.ok(out.bitrate <= s.bitrate, `${id}: no more than asked`);
		for (const other of video) {
			const direct = written(other.s);
			const same =
				!direct.plan.capped &&
				direct.plan.width === out.plan.width &&
				direct.plan.height === out.plan.height &&
				direct.plan.frameRate === out.plan.frameRate;
			if (!same) continue;
			assert.ok(
				out.bitrate >= direct.bitrate,
				`${id} writes ${out.plan.width}x${out.plan.height}@${out.plan.frameRate} at ${out.bitrate} kbps; ${other.id} asks for that size at ${direct.bitrate}`,
			);
		}
	}
	// The 4K presets, and the 60 fps vertical ones held to 30 fps.
	assert.ok(capped >= 8, `${capped} presets are capped`);

	// On a short timeline each is written as it says: no preset names a codec
	// that is held to 1080p at 4K, or one no browser encodes.
	for (const { id, s } of video) {
		assert.notEqual(s.codec, "prores", id);
		assert.deepEqual(planVideoExportCap({ ...s, durationSec: 30 }).reasons, [], id);
	}
});

test("a file is written in the codec asked for, wherever its container and the browser can", async () => {
	const { chooseVideoCodec, containerCodec, containerCodecs, MEDIABUNNY_CODEC } = await import(
		"../packages/actioneditor-core/src/export/video-codec"
	);
	const { Mp4OutputFormat, MovOutputFormat, WebMOutputFormat } = await import("mediabunny");
	const held = { mp4: new Mp4OutputFormat(), mov: new MovOutputFormat(), webm: new WebMOutputFormat() };
	for (const container of ["mp4", "mov", "webm"] as const) {
		assert.deepEqual(
			containerCodecs(container).map((codec) => MEDIABUNNY_CODEC[codec]).sort(),
			held[container].getSupportedVideoCodecs().sort(),
			`${container}: the codecs mediabunny puts in it`,
		);
	}
	assert.equal(containerCodec("webm", "h264"), "vp9");
	assert.equal(containerCodec("webm", "av1"), "av1");
	assert.equal(containerCodec("mov", "prores"), "h264");
	assert.equal(containerCodec("mp4", "h265"), "h265");

	/** A browser that encodes these, each with a software encoder or only a hardware one. */
	const browser = (encodes: Record<string, "prefer-software" | "no-preference">) => ({
		canEncodeVideo: async (codec: string, options: { hardwareAcceleration?: string } = {}) =>
			encodes[codec] === "prefer-software" || (codec in encodes && encodes[codec] === options.hardwareAcceleration),
	}) as Pick<typeof import("mediabunny"), "canEncodeVideo">;
	const asked = { format: "mp4", codec: "h265", width: 1920, height: 1080 } as const;
	assert.deepEqual(await chooseVideoCodec(browser({ avc: "prefer-software", hevc: "no-preference" }), asked), {
		codec: "h265",
		hardwareAcceleration: "no-preference",
	});
	assert.deepEqual(await chooseVideoCodec(browser({ avc: "prefer-software", vp9: "prefer-software" }), asked), {
		codec: "h264",
		hardwareAcceleration: "prefer-software",
	});
	assert.equal((await chooseVideoCodec(browser({ vp8: "prefer-software" }), { ...asked, format: "webm" }))?.codec, "vp8");
	assert.equal(await chooseVideoCodec(browser({}), asked), null);

	const { codecCapReason } = await import("../packages/actioneditor-core/src/export/export-size");
	assert.equal(codecCapReason("h265", "h264"), "this browser cannot encode H.265, so the video is H.264");
	assert.equal(codecCapReason("av1", "vp9"), "this browser cannot encode AV1, so the video is VP9");
});

test("a written size reads back as its quality id", () => {
	assert.equal(qualityIdForSize(1920, 1080), "1080p");
	assert.equal(qualityIdForSize(1080, 1920), "1080p");
	assert.equal(qualityIdForSize(3840, 2160), "4k");
	assert.equal(qualityIdForSize(1000, 562), "562p");
	assert.equal(qualityIdForSize(0, 0), "unknown");
});

test("the reduced-size notice names both sizes and the reason", () => {
	assert.equal(formatVideoSize({ width: 1920, height: 1080, frameRate: 30 }), "1920×1080 · 30 fps");
	assert.equal(formatVideoSize({ width: 1920, height: 1080 }), "1920×1080");
	assert.equal(formatVideoSize({ width: 1920, height: 1080, frameRate: 29.97003 }), "1920×1080 · 29.97 fps");
	assert.equal(
		videoReducedNotice(
			{ width: 3840, height: 2160, frameRate: 60 },
			{ width: 1920, height: 1080, frameRate: 30 },
			[LONG_VIDEO_CAP_REASON],
		),
		"Exported at 1920×1080 · 30 fps, not the 3840×2160 · 60 fps you chose: videos over 2 minutes export at up to 1080p30.",
	);
	// As chosen, or within half a frame per second of it: nothing to say.
	assert.equal(
		videoReducedNotice(
			{ width: 1920, height: 1080, frameRate: 30 },
			{ width: 1920, height: 1080, frameRate: 29.97 },
		),
		null,
	);
	// An unknown written rate is not read as a change.
	assert.equal(
		videoReducedNotice(
			{ width: 1920, height: 1080, frameRate: 60 },
			{ width: 1920, height: 1080, frameRate: null },
		),
		null,
	);
});

test("a rate read a little off is the same rate; a capped rate is still named", () => {
	// What the old WebM measurement gave for 30 fps (60 and 120 frames).
	for (const misread of [30.5, 30.25, 29.995, 29.97]) {
		assert.equal(frameRatesDiffer(30, misread), false, `30 vs ${misread}`);
		assert.equal(
			videoReducedNotice({ width: 1080, height: 1920, frameRate: 30 }, { width: 1080, height: 1920, frameRate: misread }),
			null,
			`30 fps asked, ${misread} read`,
		);
	}
	assert.equal(frameRatesDiffer(60, 30), true);
	assert.equal(frameRatesDiffer(30, 25), true);
	assert.equal(frameRatesDiffer(25, 24), true);
	assert.equal(frameRatesDiffer(30, null), false);
	assert.equal(frameRatesDiffer(undefined, 30), false);
	assert.equal(frameRatesDiffer(0, 30), false);
	assert.equal(
		videoReducedNotice({ width: 1920, height: 1080, frameRate: 60 }, { width: 1920, height: 1080, frameRate: 30 }, [LONG_VIDEO_CAP_REASON]),
		"Exported at 1920×1080 · 30 fps, not the 1920×1080 · 60 fps you chose: videos over 2 minutes export at up to 1080p30.",
	);
	// A size cap alone still reads at the clean rate.
	assert.equal(
		videoReducedNotice({ width: 1440, height: 2560, frameRate: 30 }, { width: 1080, height: 1920, frameRate: 30 }, ["VP9 encodes at up to 1080p"]),
		"Exported at 1080×1920 · 30 fps, not the 1440×2560 · 30 fps you chose: VP9 encodes at up to 1080p.",
	);
});

test("a written file's frame rate comes from its frames' timestamps", () => {
	// A WebM clock counts whole milliseconds and its blocks carry no duration.
	const webm = (frames: number, fps: number) => Array.from({ length: frames }, (_, i) => Math.round((i * 1000) / fps) / 1000);
	assert.equal(frameRateFromTimestamps(webm(60, 30), { timeResolution: 1000 }), 30, "2 s at 30 fps (read as 30.5 before)");
	assert.equal(frameRateFromTimestamps(webm(120, 30), { timeResolution: 1000 }), 30, "4 s at 30 fps (read as 30.25 before)");
	assert.equal(frameRateFromTimestamps(webm(15, 30), { timeResolution: 1000 }), 30, "half a second");
	assert.equal(frameRateFromTimestamps(webm(2, 30), { timeResolution: 1000 }), 30, "two frames");
	assert.equal(frameRateFromTimestamps(webm(150, 25), { timeResolution: 1000 }), 25);
	assert.equal(frameRateFromTimestamps(webm(120, 24), { timeResolution: 1000 }), 24);
	assert.equal(frameRateFromTimestamps(webm(120, 60), { timeResolution: 1000 }), 60);
	// An unknown clock is taken as milliseconds.
	assert.equal(frameRateFromTimestamps(webm(60, 30)), 30);
	// An MP4 clock is fine: exact rates, NTSC kept apart from the whole number.
	const mp4 = (frames: number, fps: number, scale: number) => Array.from({ length: frames }, (_, i) => Math.round((i * scale) / fps) / scale);
	assert.equal(frameRateFromTimestamps(mp4(120, 30, 90_000), { timeResolution: 90_000 }), 30);
	assert.equal(frameRateFromTimestamps(mp4(120, 30_000 / 1001, 30_000), { timeResolution: 30_000 }), 29.97);
	assert.equal(frameRateFromTimestamps(mp4(120, 24_000 / 1001, 24_000), { timeResolution: 24_000 }), 23.976);
	assert.equal(frameRateFromTimestamps(mp4(60, 25, 12_800), { timeResolution: 12_800 }), 25);
	// Reordered (B) frames arrive out of presentation order.
	const shuffled = mp4(10, 30, 90_000);
	assert.equal(frameRateFromTimestamps([shuffled[0], shuffled[3], shuffled[1], shuffled[2], shuffled[6], shuffled[4], shuffled[5], shuffled[9], shuffled[7], shuffled[8]], { timeResolution: 90_000 }), 30);
	// One frame: its duration when it has one, else unknown.
	assert.equal(frameRateFromTimestamps([0], { singleFrameDuration: 1 / 30, timeResolution: 90_000 }), 30);
	assert.equal(frameRateFromTimestamps([0], { singleFrameDuration: 0, timeResolution: 1000 }), null);
	assert.equal(frameRateFromTimestamps([], { timeResolution: 1000 }), null);
	// A variable rate is its average, not snapped to a whole number it is not near.
	assert.equal(frameRateFromTimestamps([0, 0.03, 0.08, 0.1, 0.15, 0.2], { timeResolution: 1000 }), 25);
	assert.equal(frameRateFromTimestamps([0, 0.04, 0.07, 0.13, 0.17, 0.23], { timeResolution: 1000 }), 21.739);
});
