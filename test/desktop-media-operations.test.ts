/**
 * The fixed conversions the desktop app's FFmpeg runs
 * (lib/desktop/node/media-operations.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	availableMediaOperations,
	chooseH264Encoder,
	h264ProbeArgs,
	isJoinId,
	joinFormat,
	joinListText,
	listedH264Encoders,
	parseSeconds,
	pickH264Encoder,
	planMediaOperation,
} from "../lib/desktop/node/media-operations";

const q = (values: Record<string, string>) => ({ get: (key: string) => values[key] ?? null });

test("the H.264 encoder is read from the program's own list", () => {
	const windows = " V....D libopenh264          OpenH264 H.264\n V....D h264_nvenc           NVIDIA NVENC\n A....D aac                  AAC";
	assert.equal(pickH264Encoder(windows), "libopenh264");
	assert.equal(pickH264Encoder(" V....D h264_videotoolbox    VideoToolbox H.264\n V....D libopenh264 x"), "h264_videotoolbox");
	assert.equal(pickH264Encoder(" V....D h264_nvenc           NVIDIA NVENC\n A....D aac"), null);
	assert.equal(pickH264Encoder(""), null);
});

// What a BtbN win64 LGPL build lists: Media Foundation and OpenH264 (plus graphics-chip encoders the app leaves alone).
const winBuild = [
	" V....D h264_amf             AMD AMF H.264 Encoder",
	" V....D h264_mf              H264 via MediaFoundation",
	" V....D h264_nvenc           NVIDIA NVENC H.264 encoder",
	" V....D h264_qsv             H264 (Intel Quick Sync Video acceleration)",
	" V....D libopenh264          OpenH264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10",
	" A....D aac_mf               AAC via MediaFoundation",
].join("\n");

test("on Windows, Microsoft's encoder comes before OpenH264", () => {
	assert.deepEqual(listedH264Encoders(winBuild), ["h264_mf", "libopenh264"]);
	assert.equal(pickH264Encoder(winBuild), "h264_mf");
	// aac_mf is an audio encoder and h264_mf must be a whole name, not a prefix.
	assert.deepEqual(listedH264Encoders(" A....D aac_mf  x\n V....D h264_mf_x  y"), []);
});

test("a listed encoder that fails its two-frame probe is passed over", () => {
	const tried: string[] = [];
	// Windows N without the Media Feature Pack: h264_mf is listed but cannot open.
	assert.equal(chooseH264Encoder(winBuild, (e) => (tried.push(e), e !== "h264_mf")), "libopenh264");
	assert.deepEqual(tried, ["h264_mf", "libopenh264"]);
	assert.equal(chooseH264Encoder(winBuild, () => false), null);
	tried.length = 0;
	assert.equal(chooseH264Encoder(winBuild, (e) => (tried.push(e), true)), "h264_mf");
	assert.deepEqual(tried, ["h264_mf"], "stops at the first that works");
	const probe = h264ProbeArgs("h264_mf");
	assert.deepEqual(probe.slice(-2), ["null", "-"]);
	assert.equal(probe[probe.indexOf("-c:v") + 1], "h264_mf");
	assert.equal(probe[probe.indexOf("-frames:v") + 1], "2");
});

test("Media Foundation uses Windows' software encoder at a bitrate", () => {
	const plan = planMediaOperation("compatible-mp4", "h264_mf");
	assert.deepEqual(plan?.after.slice(0, 8), ["-c:v", "h264_mf", "-b:v", "5M", "-hw_encoding", "0", "-pix_fmt", "yuv420p"]);
	assert.equal(availableMediaOperations("h264_mf").length, 9);
});

test("with no H.264 encoder only the operations that need none are offered", () => {
	assert.deepEqual(availableMediaOperations(null), ["m4a", "audio-m4a", "frame-jpg", "frame-png"]);
	assert.equal(availableMediaOperations("libopenh264").length, 9);
	assert.equal(planMediaOperation("compatible-mp4", null), null);
	assert.equal(planMediaOperation("rm -rf", "libopenh264"), null);
	assert.equal(planMediaOperation("../mp4", "libopenh264"), null);
});

test("a re-encode and the three working copies name an encoder, a bitrate and even dimensions", () => {
	const mac = planMediaOperation("compatible-mp4", "h264_videotoolbox");
	assert.deepEqual(mac?.after, ["-c:v", "h264_videotoolbox", "-b:v", "5M", "-allow_sw", "1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]);
	assert.equal(mac?.output, "out.mp4");
	const low = planMediaOperation("proxy-low", "libopenh264");
	assert.deepEqual(low?.after.slice(0, 2), ["-vf", "scale='min(960,iw*0.25)':'min(540,ih*0.25)':force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2"]);
	assert.ok(low?.after.includes("libopenh264") && low.after.includes("1M") && low.after.includes("96k"));
	assert.ok(planMediaOperation("proxy-high", "libopenh264")?.after.join(" ").includes("min(1920,iw*0.75)"));
	for (const name of ["mp4", "compatible-mp4", "proxy-low", "proxy-medium", "proxy-high"]) {
		const plan = planMediaOperation(name, "libopenh264");
		assert.ok(!plan?.after.includes("libx264") && !plan?.after.includes("-crf"), `${name} uses nothing an LGPL build lacks`);
	}
});

test("a still takes a time, checked before it reaches the command line", () => {
	assert.deepEqual(planMediaOperation("frame-jpg", null, q({ t: "12.5" })), { output: "frame.jpg", type: "image/jpeg", before: ["-ss", "12.5"], after: ["-frames:v", "1", "-q:v", "2"] });
	assert.deepEqual(planMediaOperation("frame-png", null, q({})), { output: "frame.png", type: "image/png", before: ["-ss", "0"], after: ["-frames:v", "1"] });
	for (const bad of ["-1", "1e9", "12;rm", "abc", "", " 3", "999999", "1.2.3", "-i /etc/passwd"]) {
		assert.equal(planMediaOperation("frame-jpg", null, q({ t: bad })), null, bad);
		assert.equal(parseSeconds(bad), null, bad);
	}
	assert.equal(parseSeconds("0"), 0);
	assert.equal(parseSeconds("86399.5"), 86399.5);
	assert.equal(parseSeconds("86400"), null);
});

test("a join lists only names the app wrote", () => {
	assert.equal(joinListText(3, "mp4"), "file 'seg_0000.mp4'\nfile 'seg_0001.mp4'\nfile 'seg_0002.mp4'\n");
	assert.equal(joinFormat("webm"), "webm");
	assert.equal(joinFormat("../../x"), "mp4");
	assert.equal(isJoinId("a1B2c3D4e5"), true);
	for (const bad of ["short", "has/slash12", "../../etc12", "with space1", 5, null]) assert.equal(isJoinId(bad), false, String(bad));
});
