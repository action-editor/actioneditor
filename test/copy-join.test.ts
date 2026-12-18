/**
 * Copy join — exporting untouched video by copying its packets.
 *
 * The planner half is pure and always runs. The writer half joins real files
 * made with ffmpeg (two encoders, B-frames, a trim between key frames) and
 * decodes the result with ffmpeg; it is skipped where ffmpeg is not installed.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	avcCodecStringFor,
	avcParameterSetPrefix,
	parseAvcConfig,
} from "../packages/actioneditor-core/src/export/copy-join-bitstream";
import {
	type CopyJoinPlan,
	type CopySourceFormat,
	describeCopyJoinPlan,
	type KeyFrameLookup,
	planCopyJoin,
} from "../packages/actioneditor-core/src/export/copy-join-plan";
import {
	type CopySource,
	keyFrameLookup,
	openCopySource,
	type RenderedPacket,
	snapFrameRate,
	writeCopyJoin,
} from "../packages/actioneditor-core/src/export/copy-join-writer";
import type { Project } from "../packages/actioneditor-core/src/types/project";

// ── fixtures ────────────────────────────────────────────────────────────────

const TRANSFORM = {
	position: { x: 0, y: 0 },
	scale: { x: 1, y: 1 },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
};

function clip(id: string, mediaId: string, startTime: number, inPoint: number, outPoint: number, extra: object = {}) {
	return {
		id,
		mediaId,
		trackId: "v1",
		startTime,
		duration: outPoint - inPoint,
		inPoint,
		outPoint,
		effects: [],
		audioEffects: [],
		transform: TRANSFORM,
		volume: 1,
		keyframes: [],
		...extra,
	};
}

function project(clips: ReturnType<typeof clip>[], extra: Record<string, unknown> = {}, size = { width: 1280, height: 720 }): Project {
	const mediaIds = [...new Set(clips.map((c) => c.mediaId))];
	return {
		id: "p",
		name: "p",
		createdAt: 0,
		modifiedAt: 0,
		settings: { ...size, frameRate: 30, sampleRate: 48000, channels: 2 },
		mediaLibrary: {
			items: mediaIds.map((id) => ({ id, name: id, type: "video", blob: {}, fileHandle: null, metadata: {}, thumbnailUrl: null, waveformData: null })),
		},
		timeline: {
			tracks: [{ id: "v1", type: "video", name: "V1", clips, transitions: [], locked: false, hidden: false, muted: false, solo: false }],
			subtitles: [],
			duration: Math.max(...clips.map((c) => c.startTime + c.duration)),
			markers: [],
		},
		...extra,
	} as unknown as Project;
}

function format(mediaId: string, extra: Partial<CopySourceFormat> = {}): CopySourceFormat {
	return {
		mediaId,
		codec: "avc",
		codedWidth: 1280,
		codedHeight: 720,
		rotation: 0,
		configKey: `cfg-${mediaId}`,
		nalLengthSize: 4,
		eightBit420: true,
		frameRate: 30,
		firstTimestamp: 0,
		endTimestamp: 3600,
		bitrate: 4_000_000,
		...extra,
	};
}

/** Key frames every `gop` seconds from 0. */
function everyGop(gop: number): KeyFrameLookup {
	return {
		async keyAtOrAfter(_id, time) {
			return Math.max(0, Math.ceil((time - 1e-6) / gop) * gop);
		},
		async keyAtOrBefore(_id, time) {
			return time < 0 ? null : Math.floor((time + 1e-6) / gop) * gop;
		},
	};
}

function formats(...list: CopySourceFormat[]) {
	return new Map(list.map((f) => [f.mediaId, f]));
}

function kinds(plan: CopyJoinPlan) {
	return plan.spans.map((s) => `${s.kind}:${s.start.toFixed(2)}-${s.end.toFixed(2)}`);
}

// ── planner ─────────────────────────────────────────────────────────────────

test("an untouched hour-long clip is one copy span with nothing drawn", async () => {
	const p = project([clip("c1", "m1", 0, 0, 3600)]);
	const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 3600 });
	assert.equal(plan.ok, true);
	if (!plan.ok) return;
	assert.deepEqual(kinds(plan), ["copy:0.00-3600.00"]);
	assert.equal(plan.mixedConfigs, false);
	assert.equal(plan.renderSeconds, 0);
	assert.match(describeCopyJoinPlan(plan), /60 min copied/);
});

test("a trim between key frames draws a short head and tail around the copy", async () => {
	// Source key frames every 2 s; the clip uses 1.3 s → 61.2 s of it.
	const p = project([clip("c1", "m1", 0, 1.3, 61.2)]);
	const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 59.9 });
	assert.equal(plan.ok, true);
	if (!plan.ok) return;
	assert.deepEqual(kinds(plan), ["render:0.00-0.70", "copy:0.70-58.70", "render:58.70-59.90"]);
	const copy = plan.spans[1];
	assert.equal(copy.kind === "copy" && copy.sourceStart, 2);
	assert.equal(copy.kind === "copy" && copy.sourceEnd, 60);
	assert.equal(plan.mixedConfigs, true, "drawn spans come from another encoder");
});

test("a title over the first ten seconds only costs those ten seconds", async () => {
	const p = project([clip("c1", "m1", 0, 0, 3600)], {
		textClips: [{ id: "t1", trackId: "text", startTime: 0, duration: 10, text: "Hello" }],
	});
	const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 3600 });
	assert.equal(plan.ok, true);
	if (!plan.ok) return;
	assert.deepEqual(kinds(plan), ["render:0.00-10.00", "copy:10.00-3600.00"]);
});

test("captions over the whole video leave nothing to copy", async () => {
	const p = project([clip("c1", "m1", 0, 0, 600)]);
	(p.timeline as { subtitles: unknown[] }).subtitles = [{ id: "s", text: "hi", startTime: 0, endTime: 600 }];
	const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 600 });
	assert.equal(plan.ok, false);
});

test("clips that change the picture are refused with the reason", async () => {
	const cases: Array<[object, RegExp]> = [
		[{ speed: 1.5 }, /speed/],
		[{ effects: [{ id: "e", type: "blur", params: {}, enabled: true }] }, /effect/],
		[{ transform: { ...TRANSFORM, scale: { x: 1.2, y: 1.2 } } }, /resized/],
		[{ transform: { ...TRANSFORM, crop: { x: 0.1, y: 0, width: 0.8, height: 1 } } }, /cropped/],
		[{ keyframes: [{ id: "k", time: 0, property: "opacity", value: 0 }] }, /animated/],
	];
	for (const [extra, reason] of cases) {
		const p = project([clip("c1", "m1", 0, 0, 600, extra)]);
		const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 600 });
		assert.equal(plan.ok, false);
		if (!plan.ok) assert.match(plan.clipNotes[0]?.reason ?? "", reason);
	}
});

test("volume and fades do not stop a copy: sound is mixed separately", async () => {
	const p = project([clip("c1", "m1", 0, 0, 600, { volume: 0.4, fade: { fadeIn: 2, fadeOut: 2 } })]);
	const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 600 });
	assert.equal(plan.ok, true);
});

test("the odd one out is drawn to match the format most of the timeline is in", async () => {
	// 50 min of 720p, then 2 min of a 640×360 clip (same shape, other size).
	const p = project([clip("c1", "m1", 0, 0, 3000), clip("c2", "m2", 3000, 0, 120)]);
	const plan = await planCopyJoin(
		p,
		formats(format("m1"), format("m2", { codedWidth: 640, codedHeight: 360 })),
		everyGop(2),
		{ duration: 3120 },
	);
	assert.equal(plan.ok, true);
	if (!plan.ok) return;
	assert.deepEqual(kinds(plan), ["copy:0.00-3000.00", "render:3000.00-3120.00"]);
	assert.equal(plan.width, 1280);
	assert.equal(plan.leadMediaId, "m1");
});

test("two files from the same encoder setup join with no parameter-set repeat", async () => {
	const p = project([clip("c1", "m1", 0, 0, 600), clip("c2", "m2", 600, 0, 600)]);
	const same = { configKey: "same" };
	const plan = await planCopyJoin(p, formats(format("m1", { ...same, endTimestamp: 600 }), format("m2", { ...same, endTimestamp: 600 })), everyGop(2), {
		duration: 1200,
	});
	assert.equal(plan.ok, true);
	if (!plan.ok) return;
	assert.equal(plan.mixedConfigs, false);
	assert.equal(plan.spans.length, 2);
});

test("HEVC is copied only when nothing has to be drawn or mixed", async () => {
	const hevc = { codec: "hevc" as const };
	const whole = project([clip("c1", "m1", 0, 0, 600)]);
	const ok = await planCopyJoin(whole, formats(format("m1", { ...hevc, endTimestamp: 600 })), everyGop(1), { duration: 600 });
	assert.equal(ok.ok, true);
	const trimmed = project([clip("c1", "m1", 0, 0.5, 600)]);
	const no = await planCopyJoin(trimmed, formats(format("m1", { ...hevc, endTimestamp: 600 })), everyGop(1), { duration: 599.5 });
	assert.equal(no.ok, false);
});

test("a size the source does not have, or a mostly drawn timeline, is refused", async () => {
	const p = project([clip("c1", "m1", 0, 0, 600)]);
	const sized = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 600, width: 1920, height: 1080 });
	assert.equal(sized.ok, false);
	const mostlyTitle = project([clip("c1", "m1", 0, 0, 600)], {
		textClips: [{ id: "t1", trackId: "text", startTime: 0, duration: 400 }],
	});
	const few = await planCopyJoin(mostlyTitle, formats(format("m1")), everyGop(2), { duration: 600 });
	assert.equal(few.ok, false);
	if (!few.ok) assert.match(few.reason, /33%/);
});

test("a source of another shape than the canvas is never copied", async () => {
	const p = project([clip("c1", "m1", 0, 0, 600)], {}, { width: 1080, height: 1920 });
	const plan = await planCopyJoin(p, formats(format("m1")), everyGop(2), { duration: 600 });
	assert.equal(plan.ok, false);
});

test("helpers: frame-rate snap, level for a size, avcC parameter sets", () => {
	assert.equal(snapFrameRate(29.9701), 30000 / 1001);
	assert.equal(snapFrameRate(30.001), 30);
	assert.equal(snapFrameRate(17.3), 17.3);
	assert.equal(avcCodecStringFor(1280, 720, 30), "avc1.64001f");
	assert.equal(avcCodecStringFor(1920, 1080, 30), "avc1.640028");
	assert.equal(avcCodecStringFor(1920, 1080, 60), "avc1.64002a");
	assert.equal(avcCodecStringFor(3840, 2160, 30), "avc1.640033");
	// version, profile, compat, level, 4-byte lengths, one SPS (3 bytes), one PPS (2 bytes)
	const avcC = new Uint8Array([1, 100, 0, 31, 0xff, 0xe1, 0, 3, 0x67, 1, 2, 1, 0, 2, 0x68, 9]);
	const parsed = parseAvcConfig(avcC);
	assert.equal(parsed?.nalLengthSize, 4);
	assert.equal(parsed?.parameterSets.length, 2);
	assert.deepEqual([...(avcParameterSetPrefix(avcC) ?? [])], [0, 0, 0, 3, 0x67, 1, 2, 0, 0, 0, 2, 0x68, 9]);
});

// ── writer, against real files ──────────────────────────────────────────────

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

function ffmpeg(args: string[]) {
	execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

function make(file: string, source: string, encoder: string[]) {
	ffmpeg(["-f", "lavfi", "-i", `${source}size=320x180:rate=30`, "-t", "6", "-pix_fmt", "yuv420p", ...encoder, file]);
}

function videoFrames(file: string): { count: number; times: number[] } {
	const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", file]).toString();
	const times = out.split("\n").map((l) => Number.parseFloat(l)).filter((n) => Number.isFinite(n));
	return { count: times.length, times };
}

test("writer: copied middle, drawn head and tail, three encoder setups in one track", { skip: !hasFfmpeg }, async () => {
	const mb = await import("mediabunny");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-join-"));
	const opened: CopySource[] = [];
	try {
		const a = path.join(dir, "a.mp4");
		const b = path.join(dir, "b.mp4");
		const r = path.join(dir, "r.mp4");
		// a: B-frames and a 2 s GOP. b: no B-frames, 1 s GOP, Main profile. r stands in for the browser encoder.
		make(a, "testsrc2=", ["-c:v", "libx264", "-preset", "veryfast", "-bf", "2", "-g", "60", "-profile:v", "high"]);
		make(b, "smptebars=", ["-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-g", "30", "-profile:v", "main"]);
		make(r, "color=c=red:", ["-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-g", "300", "-profile:v", "baseline"]);

		const sources = new Map<string, CopySource>();
		for (const [id, file] of [["a", a], ["b", b]] as const) {
			const source = await openCopySource(mb, id, await fs.openAsBlob(file));
			assert.ok(source, `${id} opens`);
			opened.push(source);
			sources.set(id, source);
		}
		assert.equal(sources.get("a")?.format.frameRate, 30);
		assert.notEqual(sources.get("a")?.format.configKey, sources.get("b")?.format.configKey);

		// a whole (0–6), then b from 1.5 to 5.2 (key frames at 2 and 5), then a again from 0 to 4.5.
		const p = project(
			[clip("c1", "a", 0, 0, 6), clip("c2", "b", 6, 1.5, 5.2), clip("c3", "a", 9.7, 0, 4.5)],
			{},
			{ width: 320, height: 180 },
		);
		const duration = 14.2;
		const plan = await planCopyJoin(p, new Map([...sources].map(([id, s]) => [id, s.format])), keyFrameLookup(sources), {
			duration,
			minCopySeconds: 1,
		});
		assert.equal(plan.ok, true);
		if (!plan.ok) return;
		assert.deepEqual(kinds(plan), [
			"copy:0.00-6.00",
			"render:6.00-6.50",
			"copy:6.50-9.50",
			"render:9.50-9.70",
			"copy:9.70-13.70",
			"render:13.70-14.20",
		]);
		assert.equal(plan.mixedConfigs, true);

		// Stand-in for the browser encoder: frames of r.mp4, re-timed onto the span.
		const rendered = await openCopySource(mb, "r", await fs.openAsBlob(r));
		assert.ok(rendered);
		opened.push(rendered);
		const description = new Uint8Array(rendered.decoderConfig.description as ArrayBuffer);
		async function* renderSpan(span: { start: number; end: number }): AsyncIterable<RenderedPacket> {
			const frames = Math.max(1, Math.round((span.end - span.start) * 30));
			let i = 0;
			for await (const packet of rendered!.sink.packets()) {
				if (i >= frames) break;
				yield {
					data: packet.data,
					key: packet.type === "key",
					timestamp: span.start + i / 30,
					duration: 1 / 30,
					description: i === 0 ? description : undefined,
					codec: rendered!.decoderConfig.codec,
				};
				i++;
			}
		}

		const target = new mb.BufferTarget();
		const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: false }), target });
		const videoSource = new mb.EncodedVideoPacketSource("avc");
		output.addVideoTrack(videoSource);
		await output.start();
		const seen: number[] = [];
		const stats = await writeCopyJoin({ mb, plan, sources, videoSource, renderSpan, onProgress: (s) => seen.push(s) });
		await output.finalize();
		const joined = path.join(dir, "joined.mp4");
		fs.writeFileSync(joined, new Uint8Array(target.buffer as ArrayBuffer));

		// 180 + 15 + 90 + 6 + 120 + 15 frames.
		assert.equal(stats.copiedPackets, 180 + 90 + 120);
		assert.equal(stats.renderedPackets, 15 + 6 + 15);
		assert.ok(seen.length > 5 && seen.every((s, i) => i === 0 || s >= seen[i - 1]), "progress moves forward");

		// ffmpeg must decode every frame with no error across all five joins.
		const decode = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-xerror", "-i", joined, "-f", "null", "-"]);
		assert.equal(decode.status, 0, decode.stderr.toString());
		assert.equal(decode.stderr.toString().trim(), "");
		const frames = videoFrames(joined);
		assert.equal(frames.count, 426);
		assert.ok(Math.abs(frames.times[frames.times.length - 1] - (duration - 1 / 30)) < 0.02);
		// No frame is more than a frame and a half from the one before: the joins leave no hole.
		for (let i = 1; i < frames.times.length; i++) {
			const gap = frames.times[i] - frames.times[i - 1];
			assert.ok(gap > 0 && gap < 0.051, `gap ${gap} at ${frames.times[i]}`);
		}
		if (process.env.COPY_JOIN_KEEP) {
			fs.copyFileSync(joined, process.env.COPY_JOIN_KEEP);
		}
	} finally {
		for (const source of opened) source.input.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
