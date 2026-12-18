/**
 * The GPU workers' FFmpeg (scripts/desktop/ffmpeg-lgpl, linux-x64-server) has
 * no software H.264 encoder: x264 is GPL and OpenH264 built by anyone but
 * Cisco has no patent licence. Every H.264 encode on a worker is the GPU's
 * (workers/ai-image-video/src/h264-encode.mjs, h264_args in the Python files).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
	h264Args,
	h264LiveArgs,
	NVENC_MAX_SIDE,
	NVENC_MIN_HEIGHT,
	NVENC_MIN_WIDTH,
	nvencFitFilter,
	nvencFitSize,
	withNvencFit,
	withNvencFitGraph,
} from "../workers/ai-image-video/src/h264-encode.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function files(dir: string, exts: string[]): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name === "node_modules") continue;
		const file = path.join(dir, name);
		if (statSync(file).isDirectory()) out.push(...files(file, exts));
		else if (exts.some((e) => name.endsWith(e))) out.push(file);
	}
	return out;
}

test("worker H.264 is NVENC, with x264's quality scale kept", () => {
	const args: string[] = h264Args({ crf: 16 });
	assert.deepEqual(args.slice(0, 2), ["-c:v", "h264_nvenc"]);
	assert.equal(args[args.indexOf("-cq") + 1], "16");
	assert.equal(h264Args()[h264Args().indexOf("-cq") + 1], "18");
	const live: string[] = h264LiveArgs();
	assert.deepEqual(live.slice(0, 2), ["-c:v", "h264_nvenc"]);
	assert.equal(live[live.indexOf("-tune") + 1], "ll");
});

test("no worker code asks FFmpeg for a software H.264 encoder", () => {
	const roots = ["workers/ai-image-video/src", "workers/ai-image-video/scripts", "workers/ai-image-video/comfy/custom_nodes/openreel_locked", "workers/vision/src", "workers/transcribe/src", "workers/gpu-panel"];
	const offenders: string[] = [];
	for (const root of roots) {
		for (const file of files(path.join(ROOT, root), [".mjs", ".js", ".py", ".sh"])) {
			const rel = path.relative(ROOT, file);
			if (rel === "workers/ai-image-video/scripts/check-ffmpeg-lgpl.sh") continue;
			const text = readFileSync(file, "utf8");
			if (/["'\s]-c:v["'\s,]+["']?(libx264|libopenh264)\b|-vcodec\s+(libx264|libopenh264)\b/.test(text)) offenders.push(rel);
			// NVENC has no -crf: a leftover x264 option makes FFmpeg refuse the
			// whole command ("Unrecognized option 'crf'").
			if (/["']-crf["']/.test(text)) offenders.push(`${rel} (-crf)`);
		}
	}
	assert.deepEqual(offenders, []);
});

const fits = (w: number, h: number) => w >= NVENC_MIN_WIDTH && h >= NVENC_MIN_HEIGHT && w <= NVENC_MAX_SIDE && h <= NVENC_MAX_SIDE;

test("frames NVENC takes are left alone; others are resized just enough, keeping their shape", () => {
	assert.deepEqual(nvencFitSize(1920, 1080), { width: 1920, height: 1080 });
	assert.deepEqual(nvencFitSize(146, 50), { width: 146, height: 50 });
	assert.deepEqual(nvencFitSize(641, 479), { width: 640, height: 478 });
	for (const [w, h] of [[2, 2], [40, 40], [120, 300], [512, 30], [8, 8], [32, 128], [4800, 2700], [3000, 6000]]) {
		const out = nvencFitSize(w, h);
		assert.ok(fits(out.width, out.height), `${w}x${h} -> ${out.width}x${out.height}`);
		assert.equal(out.width % 2, 0);
		assert.equal(out.height % 2, 0);
		assert.ok(Math.abs(out.width / out.height - w / h) / (w / h) < 0.08, `${w}x${h} keeps its shape`);
	}
	assert.deepEqual(nvencFitSize(40, 40), { width: 146, height: 146 });
	assert.equal(withNvencFit(""), nvencFitFilter());
	assert.equal(withNvencFit("crop=10:10"), `crop=10:10,${nvencFitFilter()}`);
});

const PY_ENCODERS = [
	"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
];

test("every worker H.264 encode goes through the NVENC fit", () => {
	// One fit per encode: an encode added without one fails here.
	const short: string[] = [];
	for (const file of files(path.join(ROOT, "workers/ai-image-video/src"), [".mjs"])) {
		const rel = path.relative(ROOT, file);
		if (rel.endsWith("h264-encode.mjs")) continue;
		const text = readFileSync(file, "utf8");
		const encodes = (text.match(/\bh264(?:Live)?Args\(/g) ?? []).length;
		const fitted = (text.match(/\bwithNvencFit(?:Graph)?\(/g) ?? []).length;
		if (fitted < encodes) short.push(`${rel}: ${encodes} encodes, ${fitted} fits`);
	}
	for (const rel of PY_ENCODERS) {
		const text = readFileSync(path.join(ROOT, rel), "utf8");
		const encodes = (text.match(/\*h264_args\(/g) ?? []).length;
		const fitted = (text.match(/(?<!def )\bwith_nvenc_fit\(/g) ?? []).length;
		if (!encodes || fitted < encodes) short.push(`${rel}: ${encodes} encodes, ${fitted} fits`);
	}
	assert.deepEqual(short, []);
	const media = readFileSync(path.join(ROOT, "workers/ai-image-video/src/ffmpeg-media.mjs"), "utf8");
	assert.match(media, /withNvencFit\(cropFilterFromRect\(rect\)\)/);
	assert.match(media, /withNvencFitGraph\(filter, "v"\),\s*"-map",\s*"\[vnv\]"/);
	const job = readFileSync(path.join(ROOT, "workers/ai-image-video/src/interview-job.mjs"), "utf8");
	assert.match(job, /withNvencFitGraph\(interviewJoinFilter\(plan, fps\), "v"\),\s*"-map",\s*"\[vnv\]"/);
});

test("the Python scripts' fit is the same filter as nvencFitFilter()", () => {
	for (const rel of PY_ENCODERS) {
		const res = spawnSync(
			"python3",
			["-c", "import ast,sys;t=ast.parse(open(sys.argv[1]).read());ns={};exec(compile(ast.Module([n for n in t.body if (isinstance(n,ast.FunctionDef) and n.name=='_nv_side') or (isinstance(n,ast.Assign) and n.targets[0].id in ('_NV_UP','_NV_DOWN','NVENC_FIT_FILTER'))],[]),'f','exec'),ns);print(ns['NVENC_FIT_FILTER'])", path.join(ROOT, rel)],
			{ encoding: "utf8" },
		);
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout.trim(), nvencFitFilter(), rel);
	}
});

test("FFmpeg's scale filter gives the sizes nvencFitSize says", (t) => {
	if (spawnSync("ffmpeg", ["-version"]).status !== 0) {
		t.skip("no ffmpeg here");
		return;
	}
	for (const [w, h] of [[40, 40], [120, 300], [512, 30], [641, 479], [1920, 1080], [4800, 2700]]) {
		const res = spawnSync(
			"ffmpeg",
			["-hide_banner", "-f", "lavfi", "-i", `color=s=${w}x${h}:d=0.04`, "-frames:v", "1", "-vf", `${withNvencFit("")},showinfo`, "-f", "null", "-"],
			{ encoding: "utf8" },
		);
		assert.equal(res.status, 0, res.stderr.slice(-300));
		const m = res.stderr.match(/showinfo.* s:(\d+)x(\d+)/);
		assert.ok(m, res.stderr.slice(-300));
		assert.deepEqual({ width: Number(m[1]), height: Number(m[2]) }, nvencFitSize(w, h), `${w}x${h}`);
	}
});

test("the fit on a -filter_complex graph resizes its video output", (t) => {
	if (spawnSync("ffmpeg", ["-version"]).status !== 0) {
		t.skip("no ffmpeg here");
		return;
	}
	const size = (args: string[]) => {
		const res = spawnSync("ffmpeg", ["-hide_banner", ...args, "-frames:v", "1", "-f", "null", "-"], { encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr.slice(-400));
		const m = res.stderr.match(/showinfo.* s:(\d+)x(\d+)/);
		assert.ok(m, res.stderr.slice(-300));
		return { width: Number(m[1]), height: Number(m[2]) };
	};
	const two = ["-f", "lavfi", "-i", "color=s=40x30:d=0.2", "-f", "lavfi", "-i", "color=c=red:s=20x20:d=0.2"];
	// Unlabelled last chain, with a quoted option before the fit (the still overlay).
	assert.deepEqual(
		size([...two, "-filter_complex", `${withNvencFitGraph("[1:v]scale=10:10[s];[0:v][s]overlay=0:0:enable='lt(t,0.1)'")},showinfo`]),
		nvencFitSize(40, 30),
	);
	// A labelled output the caller maps as [vnv] (the pull-back and the interview join).
	assert.deepEqual(
		size([...two, "-filter_complex", `${withNvencFitGraph("[0:v][1:v]overlay=0:0[v]", "v")};[vnv]showinfo[out]`, "-map", "[out]"]),
		nvencFitSize(40, 30),
	);
	// The livestream canvas stays as it is when NVENC takes it.
	assert.deepEqual(size(["-f", "lavfi", "-i", "color=s=1280x720:d=0.1", "-vf", `${withNvencFit("scale=1280:720")},showinfo`]), { width: 1280, height: 720 });
});
