/**
 * Worker JS pack: boxes pull src + workflows without a Clore image rebuild.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildWorkerRuntimePack,
	isAllowedWorkerRuntimePath,
	verifyWorkerRuntimePack,
	workerRuntimePendingFields,
} from "../lib/fleet/worker-runtime-pack";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("runtime pack includes talking-scene JS and locked workflows", () => {
	assert.equal(isAllowedWorkerRuntimePath("src/comfy-jobs.mjs"), true);
	assert.equal(isAllowedWorkerRuntimePath("src/boot.mjs"), true);
	assert.equal(isAllowedWorkerRuntimePath("comfy/workflows/i2v.json"), true);
	assert.equal(isAllowedWorkerRuntimePath("../etc/passwd"), false);
	assert.equal(isAllowedWorkerRuntimePath("src/../config.mjs"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/install-comfy.sh"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/load-after-boot.sh"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/stage-nvidia-gl.sh"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/clore-onstart.sh"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/evil.sh"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/face-box.py"), true);
	// MuseTalk's sidecar and compositor were removed 2026-12-03: the pack no longer carries them.
	assert.equal(isAllowedWorkerRuntimePath("scripts/overlay-talking-track.py"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/musetalk-run.py"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/tts-synth.py"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/translate-script.py"), true);
	// RIFE was removed (D20): its sidecar and installer no longer ride the pack.
	assert.equal(isAllowedWorkerRuntimePath("scripts/rife-interpolate.py"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/install-rife.sh"), false);
	assert.equal(isAllowedWorkerRuntimePath("scripts/tts-visemes.py"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/set-cuboid.py"), true);
	assert.equal(isAllowedWorkerRuntimePath("scripts/object-bake.py"), true);
	assert.equal(
		isAllowedWorkerRuntimePath("comfy/custom_nodes/openreel_locked/nodes.py"),
		true,
	);
	assert.equal(
		isAllowedWorkerRuntimePath("comfy/custom_nodes/other/nodes.py"),
		false,
	);

	const pack = buildWorkerRuntimePack(ROOT);
	assert.ok(pack.rev.length >= 8);
	const paths = new Set(pack.files.map((f) => f.path));
	assert.ok(paths.has("scripts/face-box.py"));
	assert.ok(!paths.has("scripts/overlay-talking-track.py"));
	assert.ok(!paths.has("scripts/musetalk-run.py"));
	assert.ok(!paths.has("comfy/workflows/talking_scene.json"));
	assert.ok(paths.has("scripts/tts-synth.py"));
	assert.ok(paths.has("scripts/translate-script.py"));
	assert.ok(paths.has("scripts/tts-visemes.py"));
	assert.ok(paths.has("scripts/set-cuboid.py"));
	assert.ok(paths.has("scripts/object-bake.py"));
	// Boot-time shell rides the pack too, so a loader or Vulkan fix reaches a
	// live box. The image workflows exclude the same three paths.
	assert.ok(paths.has("scripts/load-after-boot.sh"));
	assert.ok(paths.has("scripts/stage-nvidia-gl.sh"));
	assert.ok(paths.has("scripts/clore-onstart.sh"));
	assert.ok(paths.has("src/image-payload.mjs"));
	assert.ok(paths.has("src/llm-tier.mjs"));
	for (const wf of [".github/workflows/build-ai-image-video.yml"]) {
		const text = readFileSync(join(ROOT, wf), "utf8");
		for (const p of ["load-after-boot.sh", "stage-nvidia-gl.sh", "clore-onstart.sh"]) {
			assert.match(text, new RegExp(`- "!workers/ai-image-video/scripts/${p.replace(".", "\\.")}"`), `${wf} excludes ${p}`);
		}
	}
	const editorWf = readFileSync(join(ROOT, ".github/workflows/build-browser-editor.yml"), "utf8");
	for (const p of ["load-after-boot.sh", "stage-nvidia-gl.sh", "clore-onstart.sh"]) {
		assert.doesNotMatch(editorWf, new RegExp(`^\\s*- "workers/ai-image-video/scripts/${p.replace(".", "\\.")}"`, "m"), `editor build does not trigger on ${p}`);
	}
	assert.ok(paths.has("src/set-cuboid.mjs"));
	assert.ok(paths.has("src/object-bake.mjs"));
	assert.ok(paths.has("src/blender-spawn.mjs"));
	assert.ok(paths.has("src/comfy-jobs.mjs"));
	assert.ok(paths.has("src/nudenet.mjs"));
	assert.ok(paths.has("src/gate-still.mjs"));
	assert.ok(paths.has("src/ffmpeg-media.mjs"));
	assert.ok(paths.has("src/speaker-face.mjs"));
	assert.ok(paths.has("src/runtime-pack.mjs"));
	assert.ok(paths.has("src/boot.mjs"));
	assert.ok(paths.has("comfy/workflows/i2v.json"));
	assert.ok(paths.has("comfy/workflows/talking_s2v.json"));
	assert.ok(paths.has("comfy/workflows/flux2_klein_edit.json"));
	assert.ok(!paths.has("comfy/workflows/qwen_image_edit.json"), "compose is klein only");
	// The locked node ships now. clore-sha-aa60818 allows the path and skips
	// (rather than aborts on) anything it does not, so a Wan sampler change in
	// nodes.py and its input mapping in src/comfy-runtime.mjs land on one rev
	// instead of splitting across a pack and an image build.
	assert.ok(paths.has("comfy/custom_nodes/openreel_locked/nodes.py"));
	// Load-order fix for older diffusers; the image workflow excludes the path.
	assert.ok(paths.has("comfy/custom_nodes/0_openreel_compat/prestartup_script.py"));
	assert.ok(paths.has("comfy/custom_nodes/0_openreel_compat/__init__.py"));
	assert.match(
		readFileSync(join(ROOT, ".github/workflows/build-ai-image-video.yml"), "utf8"),
		/- "!workers\/ai-image-video\/comfy\/custom_nodes\/0_openreel_compat\/\*\.py"/,
	);
	assert.deepEqual(verifyWorkerRuntimePack(pack), []);
	assert.equal(workerRuntimePendingFields(ROOT).runtimeRev, pack.rev);
});

test("applyRuntimePackFiles writes allowlisted files and rejects a bad hash", async () => {
	const { applyRuntimePackFiles, isAllowedWorkerRuntimePath, RELOAD_EXIT } =
		await import("../workers/ai-image-video/src/runtime-pack.mjs");
	assert.equal(RELOAD_EXIT, 75);
	assert.equal(isAllowedWorkerRuntimePath("src/foo.mjs"), true);
	assert.equal(
		isAllowedWorkerRuntimePath("comfy/custom_nodes/openreel_locked/nodes.py"),
		true,
	);
	const dir = await mkdtemp(join(tmpdir(), "runtime-pack-"));
	try {
		applyRuntimePackFiles(
			[
				{
					path: "src/hello.mjs",
					sha256:
						"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
					content: "hello",
				},
			],
			dir,
		);
		assert.equal(await readFile(join(dir, "src/hello.mjs"), "utf8"), "hello");
		assert.throws(
			() =>
				applyRuntimePackFiles(
					[{ path: "src/hello.mjs", sha256: "dead", content: "hello" }],
					dir,
				),
			/sha256/,
		);
		assert.throws(
			() =>
				applyRuntimePackFiles(
					[{ path: "scripts/evil.sh", sha256: "x", content: "x" }],
					dir,
				),
			/no allowed files/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("runtime pack canApply is idle-only", async () => {
	const { runtimePackCanApply } = await import(
		"../workers/ai-image-video/src/runtime-pack.mjs"
	);
	assert.equal(runtimePackCanApply({}), true);
	assert.equal(runtimePackCanApply({ comfyBusy: true }), false);
	assert.equal(runtimePackCanApply({ chromeJobs: 1 }), false);
	assert.equal(runtimePackCanApply({ comfyJobs: 2 }), false);
	assert.equal(runtimePackCanApply({ livestreamLive: true }), false);
	assert.equal(runtimePackCanApply({ comfyInstallRunning: true }), false);
	assert.equal(
		runtimePackCanApply({
			comfyInstallRunning: true,
			comfyInstallFailed: true,
		}),
		true,
	);
});

test("next Clore cycle starts boot.mjs and pending advertises runtimeRev", () => {
	assert.match(read("workers/ai-image-video/Dockerfile"), /src\/boot\.mjs/);
	assert.match(read("lib/fleet/rent.ts"), /printf %s src\)\/boot\.mjs/);
	assert.match(read("app/api/worker/pending/route.ts"), /runtimeRev/);
	assert.match(read("app/api/worker/pending/route.ts"), /workerRuntimePendingFields/);
	assert.ok(existsSync(join(ROOT, "app/api/worker/runtime/route.ts")));
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /maybeApplyRuntimePack/);
	assert.match(read("workers/ai-image-video/src/context-pool.mjs"), /totalActiveJobs/);
	assert.match(read("workers/ai-image-video/src/boot.mjs"), /RELOAD_EXIT/);
	// The built pack and its revision are carried into the server (vite.config.mts
	// RUNTIME_FILES): the folder the build step writes, not the worker's sources.
	const runtimeFiles = read("vite.config.mts").match(/const RUNTIME_FILES = \[([\s\S]*?)\n\];/)?.[1] ?? "";
	assert.match(runtimeFiles, /^\t"lib\/fleet\/generated",$/m);
	assert.doesNotMatch(runtimeFiles.replace(/^\s*\/\/.*$/gm, ""), /salad-worker|workers\/ai-image-video/);
	assert.match(read("package.json"), /build-worker-runtime-pack/);
	assert.match(read("lib/fleet/worker-runtime-pack.ts"), /worker-runtime-rev\.json/);
	assert.match(read("lib/fleet/worker-runtime-pack.ts"), /cachedPendingRev/);
});
