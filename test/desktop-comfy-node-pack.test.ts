/**
 * Install Action Editor nodes and the path-clean node pack
 * (the desktop ComfyUI plan, stage 3, D2, D9).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
	archiveUrl,
	insideArchive,
	keptInPack,
	OUR_PACK_FOLDERS,
	packFolderState,
	parseMarker,
	pipCommandFor,
	safeRequirements,
	THIRD_PARTY_PACKS,
	torchConstraints,
} from "../lib/desktop/comfy/node-pack";

const read = (p: string) => readFileSync(p, "utf8");
const PACK = "workers/ai-image-video/comfy/custom_nodes";

test("requirements: the box's filter, and nothing that could swap Torch", () => {
	const wrapper = "ftfy\naccelerate>=1.2.1\neinops\ndiffusers>=0.33.0\npeft>=0.17.0\nsentencepiece>=0.2.0\nprotobuf\npyloudnorm\ngguf>=0.17.1\nopencv-python\nscipy";
	assert.deepEqual(safeRequirements(wrapper), ["ftfy", "accelerate>=1.2.1", "einops", "peft>=0.17.0", "sentencepiece>=0.2.0", "protobuf", "pyloudnorm", "gguf>=0.17.1", "opencv-python", "scipy"]);
	const risky = [
		"torch>=2.4",
		"torchvision",
		"TorchAudio==2.5",
		"xformers",
		"triton ; sys_platform == 'linux'",
		"flash-attn",
		"flash_attn>=2",
		"--extra-index-url https://download.pytorch.org/whl/cu124",
		"-e .",
		"sam2 @ git+https://github.com/x/y",
		"https://example.com/pkg.whl",
		"# comment",
		"",
		"numpy<2 # pinned",
		"numpy<2",
	].join("\r\n");
	assert.deepEqual(safeRequirements(risky), ["numpy<2"]);
});

test("Torch is held at what is installed", () => {
	assert.deepEqual(torchConstraints("torch=2.9.0+cu128\ntorchvision=0.24.0\nnoise\ntorchaudio=2.9.0\n"), ["torch==2.9.0+cu128", "torchvision==0.24.0", "torchaudio==2.9.0"]);
	assert.deepEqual(torchConstraints(""), []);
	assert.equal(pipCommandFor("/a/req.txt", "/My Files/c.txt"), 'python -m pip install -r /a/req.txt -c "/My Files/c.txt"');
});

test("third-party packs: pinned commits, GitHub's zip, its top folder dropped", () => {
	for (const pack of THIRD_PARTY_PACKS) {
		assert.match(pack.sha, /^[0-9a-f]{40}$/);
		assert.equal(archiveUrl(pack), `https://codeload.github.com/${pack.repo}/zip/${pack.sha}`);
		// The box clones the same repositories (scripts/install-comfy.sh).
		if (!pack.desktopOnly) assert.ok(read("workers/ai-image-video/scripts/install-comfy.sh").includes(`https://github.com/${pack.repo}.git`), pack.repo);
	}
	assert.equal(insideArchive("ComfyUI-WanVideoWrapper-a7439db/nodes.py"), "nodes.py");
	assert.equal(insideArchive("ComfyUI-WanVideoWrapper-a7439db/"), null);
	assert.equal(insideArchive("ComfyUI-WanVideoWrapper-a7439db/wanvideo/"), null);
	assert.equal(insideArchive("top"), null);
	assert.ok(keptInPack("wanvideo/modules/model.py"));
	assert.ok(!keptInPack("wanvideo/__pycache__/model.cpython-312.pyc"));
	assert.ok(!keptInPack(".github/workflows/x.yml"));
});

test("a folder we did not write is never replaced", () => {
	const marker = parseMarker('{"id":"wan-wrapper","version":"abc","installedAt":"x"}');
	assert.equal(packFolderState(false, null, "wan-wrapper", "abc"), "absent");
	assert.equal(packFolderState(true, null, "wan-wrapper", "abc"), "foreign");
	assert.equal(packFolderState(true, marker, "video-helper", "abc"), "foreign");
	assert.equal(packFolderState(true, marker, "wan-wrapper", "abc"), "current");
	assert.equal(packFolderState(true, marker, "wan-wrapper", "def"), "old");
	assert.equal(parseMarker("not json"), null);
	assert.equal(parseMarker('{"id":1}'), null);
});

test("the app ships every file of our two folders, and the boxes' list is the same", () => {
	const pack = read("desktop/src/comfy-pack.ts");
	for (const folder of OUR_PACK_FOLDERS) {
		const files = readdirSync(`${PACK}/${folder}`).filter((f) => f.endsWith(".py")).sort();
		for (const file of files) assert.ok(pack.includes(`custom_nodes/${folder}/${file}";`), `${folder}/${file} is bundled`);
		const listed = [...pack.matchAll(new RegExp(`custom_nodes/${folder}/([\\w.-]+\\.py)";`, "g"))].map((m) => m[1]).sort();
		assert.deepEqual(listed, files, `${folder}: bundled = on disk`);
	}
	assert.match(read("scripts/desktop/build-main.mjs"), /loader: \{ "\.py": "text", "\.txt": "text" \}/);
});

test("the pack reads no box path first off a box (D9)", () => {
	const nodes = read(`${PACK}/openreel_locked/nodes.py`);
	const trellis = read(`${PACK}/openreel_locked/trellis_v1.py`);
	// Every /app, /opt or /data default is a fallback behind an environment variable or an existence check.
	assert.doesNotMatch(nodes, /os\.environ\.get\("FACE_YUNET_ONNX", "\/opt/);
	assert.match(nodes, /_first_existing\(\s*"\/opt\/vision-index\/yunet\.onnx",\s*os\.path\.join\(_models_root\(\), "face", "yunet\.onnx"\)/);
	assert.doesNotMatch(nodes, /musetalk-run\.py/, "MuseTalk is removed");
	assert.match(trellis, /OPENREEL_TRELLIS_DIR"\) or _vendor\("TRELLIS"\)/);
	assert.match(nodes, /known = _registered\(folder, filename\)/);
	// A literal "ffmpeg" program name is gone: the pack finds one (PATH, imageio-ffmpeg).
	assert.doesNotMatch(nodes, /^\s*"ffmpeg",$/m);
});

test("the pack picks an H.264 encoder that works here, NVENC on the boxes as before", () => {
	const src = read(`${PACK}/openreel_locked/nodes.py`);
	const head = src.slice(0, src.indexOf("def _comfy_base"));
	const script = String.raw`
import json, os, sys
ns = {"__file__": "/x/nodes.py"}
exec(compile(sys.stdin.read(), "nodes_head", "exec"), ns)
out = {"nvenc": ns["h264_args"](16), "vt": ns["h264_args"](16, "h264_videotoolbox"), "mf": ns["h264_args"](16, "h264_mf")}
os.environ["OPENREEL_H264_ENCODER"] = "h264_amf"
out["env"] = ns["_h264_encoder"]("ffmpeg-not-there")
print(json.dumps(out))
`;
	const run = spawnSync("python3", ["-I", "-c", script], { input: head, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	const out = JSON.parse(run.stdout);
	assert.deepEqual(out.nvenc, ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "16", "-b:v", "0"]);
	assert.deepEqual(out.vt.slice(0, 2), ["-c:v", "h264_videotoolbox"]);
	assert.deepEqual(out.mf.slice(0, 2), ["-c:v", "h264_mf"]);
	assert.equal(out.env, "h264_amf");
	assert.match(src, /if not chosen and os\.path\.isdir\("\/app\/comfy"\):\s*chosen = "h264_nvenc"/);
	assert.doesNotMatch(src, /libx264/, "never x264 (GPL), test/worker-h264-encode.test.ts");
});
