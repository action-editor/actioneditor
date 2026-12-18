/**
 * Chrome stays ready while Comfy weights pull in the background.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("worker boots Chrome-ready and prefetches Comfy without starting it", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	const prefetch = read("workers/ai-image-video/src/comfy-prefetch.mjs");
	const rest = read("workers/ai-image-video/src/rest.mjs");
	const fetch = read("workers/ai-image-video/scripts/fetch-comfy-weights.mjs");
	assert.match(controller, /startComfyInstall/);
	assert.match(controller, /startComfyPrefetch/);
	assert.match(controller, /until \$\{missing\.join/);
	assert.match(prefetch, /never starts/);
	assert.doesNotMatch(prefetch, /startComfy\(/);
	assert.match(prefetch, /--no-compile/);
	assert.match(prefetch, /llmOnlyBox\(\)/);
	assert.match(rest, /comfyPrefetch/);
	assert.match(fetch, /noCompile/);
	assert.match(fetch, /commandOk\("hf"\)/);
	assert.match(fetch, /fileDownloadUrls/);
	assert.match(fetch, /pullFromUrls/);
});

test("a dead controller's weight loaders are stopped, live ones are not", async () => {
	const { orphanPrefetchPids } = await import("../workers/ai-image-video/src/comfy-prefetch.mjs");
	const fetchCmd = "/usr/local/bin/node /app/scripts/fetch-comfy-weights.mjs --bundle=qwen-image --no-compile";
	const aria = "aria2c -x 8 -c -d /app/comfy/ComfyUI/models/diffusion_models -o a.safetensors https://x/a";
	const pids = orphanPrefetchPids([
		// The 117322 shape: the old controller's fetch at parent 1, the new one's beside it.
		{ pid: 100, ppid: 1, cmd: fetchCmd },
		{ pid: 101, ppid: 100, cmd: aria },
		{ pid: 200, ppid: 50, cmd: fetchCmd },
		{ pid: 201, ppid: 200, cmd: aria },
		// A killed fetch leaves its aria2c behind.
		{ pid: 300, ppid: 1, cmd: aria },
		// Not ours to touch.
		{ pid: 50, ppid: 1, cmd: "node src/controller.mjs" },
		{ pid: 400, ppid: 1, cmd: "aria2c -d /opt/models -o b.bin https://x/b" },
	]);
	assert.deepEqual(pids.sort((a: number, b: number) => a - b), [100, 101, 300]);
	const prefetch = read("workers/ai-image-video/src/comfy-prefetch.mjs");
	assert.match(prefetch, /await stopOrphanFetches\(\);\s+const result = await runBundle/);
});

test("Comfy jobs wait for the matching closed bundle", async () => {
	const { bundleForComfyJob } = await import(
		"../workers/ai-image-video/src/comfy-bundle-status.mjs"
	);
	assert.equal(
		bundleForComfyJob({ tool: "editor_generate_mesh" }),
		"trellis",
	);
	assert.equal(
		bundleForComfyJob({ tool: "editor_generate_product_mesh" }),
		"trellis",
	);
	assert.equal(
		bundleForComfyJob({ tool: "editor_compose_image" }),
		"flux2-klein",
	);
	assert.equal(
		bundleForComfyJob({ tool: "editor_animate_scene", args: {} }),
		"wan-i2v-14b",
	);
	assert.equal(
		bundleForComfyJob({
			tool: "editor_animate_scene",
			args: { backend: "t2v" },
		}),
		"wan-t2v-14b",
	);
	assert.equal(
		bundleForComfyJob({
			tool: "editor_animate_scene",
			args: { backend: "hunyuan15" },
		}),
		// HunyuanVideo is removed: an old caller's backend runs Wan.
		"wan-i2v-14b",
	);
	assert.equal(
		bundleForComfyJob({
			tool: "editor_animate_scene",
			args: { closeUp: true, script: "hello" },
		}),
		// Every speaking scene is S2V, MuseTalk's close-up idle included.
		"wan-s2v-14b",
	);
	const { bundlesForComfyJob } = await import(
		"../workers/ai-image-video/src/comfy-bundle-status.mjs"
	);
	assert.deepEqual(
		bundlesForComfyJob({
			tool: "editor_animate_scene",
			args: { script: "hello" },
		}),
		["wan-s2v-14b"],
	);
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_animate_scene", args: { backend: "wan", script: "hello" } }), ["wan-s2v-14b"]);
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_animate_scene", args: { backend: "t2v", prompt: "a street" } }), ["wan-t2v-14b"]);
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_interview" }).slice(-2), ["wan-i2v-14b", "wan-s2v-14b"]);
	assert.deepEqual(
		bundlesForComfyJob({
			tool: "editor_animate_scene",
			args: {
				videoUrl: "https://example.com/walk.mp4",
				script: "hello",
				voiceId: "af_heart",
			},
		}),
		// No clip lip-sync any more: the worker redraws from a still with S2V, or refuses.
		["wan-s2v-14b"],
	);
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_upscale_video" }), []);
	assert.deepEqual(bundlesForComfyJob({ tool: "media_understand" }), []);
	assert.deepEqual(bundlesForComfyJob({ tool: "queue_qc_render" }), []);
});

test("HF hub snapshot symlinks count as present", async () => {
	const { entryComplete } = await import(
		"../workers/ai-image-video/src/comfy-bundle-status.mjs"
	);
	const root = mkdtempSync(join(tmpdir(), "hf-snap-"));
	const blobs = join(root, "blobs");
	const snap = join(root, "snapshots", "abc");
	mkdirSync(blobs, { recursive: true });
	mkdirSync(snap, { recursive: true });
	writeFileSync(join(blobs, "sha"), "vae");
	symlinkSync(join(blobs, "sha"), join(snap, "diffusion_pytorch_model.safetensors"));
	assert.equal(
		entryComplete({
			absDir: root,
			matchFile: "diffusion_pytorch_model.safetensors",
		}),
		true,
	);
});

test("S2V pulls right after the I2V pair, and the removed bundles are not in the order", async () => {
	const { backgroundOrder } = await import("../workers/ai-image-video/src/comfy-prefetch.mjs");
	const full = backgroundOrder();
	assert.equal(full.indexOf("wan-s2v-14b"), full.indexOf("wan-i2v-14b") + 1);
	assert.ok(full.indexOf("wan-t2v-14b") > full.indexOf("wan-s2v-14b"));
	for (const removed of ["hunyuanvideo15", "hunyuan3d", "sdxl", "musetalk"]) {
		assert.ok(!full.includes(removed), removed);
	}
});

test("prefetch reports unknown while a bundle is still arriving", () => {
	const prefetch = read("workers/ai-image-video/src/comfy-prefetch.mjs");
	assert.match(prefetch, /postBundleFeature\(bundleId, "unknown"\)/);
	assert.match(prefetch, /postBundleFeature\(bundleId, "pass"\)/);
	assert.match(prefetch, /postBundleFeature\(bundleId, "fail"\)/);
	assert.match(prefetch, /comfy_prefetch/);
	assert.match(prefetch, /requestPrefetch/);
	assert.match(prefetch, /prioritizePrefetch/);
	assert.match(prefetch, /preempt/);
	assert.match(prefetch, /drainExtras/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /prioritizePrefetch/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /shouldRecycleLeftoverChromeForComfy/);
	assert.ok(
		prefetch.indexOf("await drainExtras()") <
			prefetch.indexOf("for (const bundleId of backgroundOrder())"),
		"Qwen extras must pull before Wan",
	);
	assert.doesNotMatch(prefetch, /COMFY_PREFETCH_HV15/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /\/control\/prefetch/);
	assert.match(rest, /prioritizePrefetch\(bundle\)/);
	assert.match(rest, /\/control\/comfy-install/);
	assert.match(prefetch, /Do not latch/);
	assert.doesNotMatch(prefetch, /done: status === "pass"/);
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /prefetchRequests/);
	assert.match(pending, /runtimeRev/);
	assert.match(pending, /prefetch_wanted/);
	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.match(heartbeat, /comfyReady/);
	assert.match(heartbeat, /upscale/);
	assert.match(heartbeat, /mergePrefetchHeartbeat/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /upscaleBinariesPresent/);
});

test("app BUNDLE_FEATURE stays aligned with the worker inventory", async () => {
	const plan = await import("../workers/ai-image-video/src/stack-plan.mjs");
	const { BUNDLE_FEATURE } = await import("../lib/fleet/features");
	assert.deepEqual(BUNDLE_FEATURE, plan.BUNDLE_FEATURE);
});

test("a bundle that reads complete still loses its retired files", async () => {
	const { existsSync, truncateSync } = await import("node:fs");
	const root = mkdtempSync(join(tmpdir(), "retire-"));
	const prev = process.env.COMFY_MODELS_DIR;
	process.env.COMFY_MODELS_DIR = root;
	try {
		mkdirSync(join(root, "loras"), { recursive: true });
		const old = join(root, "loras", "Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors");
		const sameNameOtherSize = join(root, "loras", "Wan_2_2_I2V_A14B_LOW_lightx2v_4step_lora_260412_rank_64_fp16.safetensors");
		writeFileSync(old, Buffer.alloc(0));
		writeFileSync(sameNameOtherSize, Buffer.alloc(10));
		const { removeRetiredFiles } = await import("../workers/ai-image-video/src/comfy-prefetch.mjs");
		// Sizes do not match the retired files, so nothing goes.
		assert.deepEqual(removeRetiredFiles("wan-draft-lora"), []);
		assert.ok(existsSync(old));
		truncateSync(old, 630_695_648);
		assert.deepEqual(removeRetiredFiles("wan-draft-lora"), [old]);
		assert.ok(!existsSync(old));
		assert.ok(existsSync(sameNameOtherSize));
	} finally {
		if (prev === undefined) delete process.env.COMFY_MODELS_DIR;
		else process.env.COMFY_MODELS_DIR = prev;
	}
});

test("a retired folder goes only when its total size matches", async () => {
	const { existsSync, rmSync } = await import("node:fs");
	const root = mkdtempSync(join(tmpdir(), "retire-dir-"));
	const prev = process.env.COMFY_MODELS_DIR;
	process.env.COMFY_MODELS_DIR = root;
	try {
		const { retiredFilesPresent } = await import("../workers/ai-image-video/src/comfy-bundle-status.mjs");
		const entry = { retires: [{ path: "diffusers/old-model", bytes: 30, dir: true }] };
		const dir = join(root, "diffusers", "old-model");
		mkdirSync(join(dir, "unet"), { recursive: true });
		writeFileSync(join(dir, "model_index.json"), Buffer.alloc(10));
		writeFileSync(join(dir, "unet", "weights.bin"), Buffer.alloc(10));
		assert.deepEqual(retiredFilesPresent(entry), []);
		writeFileSync(join(dir, "unet", "config.json"), Buffer.alloc(10));
		assert.deepEqual(retiredFilesPresent(entry), [dir]);
		for (const p of retiredFilesPresent(entry)) rmSync(p, { recursive: true });
		assert.ok(!existsSync(dir));
		assert.ok(existsSync(join(root, "diffusers")));
	} finally {
		if (prev === undefined) delete process.env.COMFY_MODELS_DIR;
		else process.env.COMFY_MODELS_DIR = prev;
	}
});
