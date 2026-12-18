/**
 * salad-bake-tier.test.ts — what the image carries, and how that is checked.
 *
 * The behaviour under test is why a SaladCloud group can boot at all. An image is
 * pulled on every node allocation, Salad reallocates constantly, and a node that is
 * still pulling gets replaced by another node that starts pulling from scratch — so
 * on 2026-08-09 a 6.2GB image left the group with two instances in `creating` and
 * none `running` for 89 minutes. The tier decides how much of that 6.2GB is weights
 * nobody on that node will open.
 *
 * Sibling to test/salad-model-bake.test.ts, which asserts the same rules at the
 * string level across the Dockerfile and the workflows. This file exercises the
 * decisions themselves.
 */

import assert from "node:assert/strict";
import test from "node:test";

const PLAN = "../workers/ai-image-video/src/model-plan.mjs";
const MIRROR = "../workers/ai-image-video/src/model-mirror.mjs";

/** Fresh module instance: both modules read process.env at call time, not import time. */
async function loadPlan() {
	return (await import(`${PLAN}?t=${Math.random()}`)) as typeof import("../workers/ai-image-video/src/model-plan.mjs");
}

const HEAVY = [
	"bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF",
	"onnx-community/chatterbox-ONNX",
	"onnx-community/whisper-medium.en_timestamped",
];
/** First-boot Comfy companions. Never an image bake — Clore kills ~10GB pulls. */
const FIRST_BOOT = [
	"lightx2v/Wan2.2-Distill-Loras",
	"Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
	"Wan-AI/Wan2.2-I2V-A14B",
	"TMElyralab/MuseTalk",
	"stabilityai/sd-vae-ft-mse",
];
const HOT = [
	"onnx-community/Kokoro-82M-v1.0-ONNX",
	"Xenova/whisper-tiny.en",
	"unsloth/Qwen3-0.6B-GGUF",
];

test("an unset tier bakes the hot weights and streams the heavy ones", async () => {
	delete process.env.MODEL_BAKE;
	const plan = await loadPlan();
	assert.equal(plan.bakeTier(), "core");
	for (const repo of HOT) {
		assert.ok(plan.bakesRepo(repo), `${repo} is opened by nearly every job`);
	}
	for (const repo of [...HEAVY, ...FIRST_BOOT]) {
		assert.ok(
			!plan.bakesRepo(repo),
			`${repo} is ~1GB for one feature and must stream, or every allocation pays for it`,
		);
	}
});

test("a typo in the build arg ships a larger image, not a failed build", async () => {
	process.env.MODEL_BAKE = "kore";
	const plan = await loadPlan();
	// Falling back to `core` rather than throwing: this is read inside a docker
	// build, where an exception is a build that produces no image at all.
	assert.equal(plan.bakeTier(), "core");
	delete process.env.MODEL_BAKE;
});

test("all bakes everything and none bakes nothing", async () => {
	const plan = await loadPlan();
	for (const repo of [...HOT, ...HEAVY]) {
		assert.ok(plan.bakesRepo(repo, "all"));
		assert.ok(!plan.bakesRepo(repo, "none"));
	}
	for (const repo of FIRST_BOOT) {
		assert.ok(
			!plan.bakesRepo(repo, "all"),
			`${repo} is a first-boot Comfy bundle and must not land in MODEL_BAKE=all`,
		);
	}
});

test("a flat pack with no row in the table is never baked", async () => {
	const plan = await loadPlan();
	// browser-i2v was hard links to the SD-Turbo graphs and left the table with
	// them (2026-11-21). The portrait pack is the only flat pack left, and a
	// name the table does not know has no source repo to flatten from.
	assert.deepEqual(Object.keys(plan.PACK_SOURCE_REPO), ["browser-talking-portrait"]);
	for (const tier of ["all", "core", "none"] as const) {
		assert.equal(plan.bakesPack("browser-i2v", tier), false);
	}
	assert.equal(plan.bakesRepo("schmuell/sd-turbo-ort-web", "all"), false);
	assert.equal(plan.bakesRepo("Xenova/clip-vit-base-patch16", "all"), false);
});

test("PREWARM_BROWSER_AI outranks the tier for the portrait pack", async () => {
	// The flag is how a build asks for the pack. A tier that quietly overruled it
	// would recreate the bug where the pack went unbaked for months while every
	// build reported success and editor_generate_portrait said "no pack installed".
	process.env.PREWARM_BROWSER_AI = "1";
	const plan = await loadPlan();
	for (const tier of ["core", "all", "none"] as const) {
		assert.equal(
			plan.bakesPack("browser-talking-portrait", tier),
			true,
			`a build that asked for the portrait pack must bake it at tier ${tier}`,
		);
	}
	delete process.env.PREWARM_BROWSER_AI;
	const lean = await loadPlan();
	assert.equal(lean.bakesPack("browser-talking-portrait", "all"), false);
});

test("every core repo is one the bake table can actually fetch", async () => {
	const plan = await loadPlan();
	const { readFileSync } = await import("node:fs");
	const { fileURLToPath } = await import("node:url");
	const { dirname, resolve } = await import("node:path");
	const here = dirname(fileURLToPath(import.meta.url));
	const table = readFileSync(
		resolve(here, "../workers/ai-image-video/src/stack-plan.mjs"),
		"utf8",
	);
	for (const repo of plan.CORE_REPOS) {
		assert.ok(
			table.includes(`repo: "${repo}"`),
			`${repo} is in the core tier but not in the bake table, so nothing would be baked for it`,
		);
	}
});

test("the mirror probe asks for one byte, not a HEAD", async () => {
	// Supabase's public object endpoint answers HEAD with 400 on paths it serves
	// perfectly well over GET, so a HEAD-based check would report every streamed
	// weight as missing and fail a build that is actually fine.
	const seen: Array<{ url: string; headers: Record<string, string> }> = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
		seen.push({
			url: String(url),
			headers: (init.headers ?? {}) as Record<string, string>,
		});
		return {
			ok: String(url).includes("/good/"),
			arrayBuffer: async () => new ArrayBuffer(1),
		} as unknown as Response;
	}) as typeof globalThis.fetch;

	try {
		process.env.HF_MIRROR_BASE = "https://example.test/good/models";
		process.env.WORKER_APP_BASE_URL = "";
		const { mirrorHas } = (await import(`${MIRROR}?t=${Math.random()}`)) as typeof import("../workers/ai-image-video/src/model-mirror.mjs");
		assert.equal(await mirrorHas("/repo/resolve/main/model.onnx"), true);
		assert.equal(seen.length, 1);
		assert.equal(
			seen[0].url,
			"https://example.test/good/models/repo/resolve/main/model.onnx",
		);
		assert.equal(seen[0].headers.Range, "bytes=0-0");
	} finally {
		globalThis.fetch = realFetch;
		delete process.env.HF_MIRROR_BASE;
		delete process.env.WORKER_APP_BASE_URL;
	}
});

test("a miss on the bucket falls through to the app proxy before giving up", async () => {
	// The ordered chain is the reason a half-filled bucket is safe: without the
	// proxy behind it, a bucket miss goes to huggingface.co, which is the datacenter
	// 403 the mirror exists to route around.
	const tried: string[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (url: string) => {
		tried.push(String(url));
		return {
			ok: String(url).includes("/api/model-proxy"),
			arrayBuffer: async () => new ArrayBuffer(1),
		} as unknown as Response;
	}) as typeof globalThis.fetch;

	try {
		process.env.HF_MIRROR_BASE = "https://bucket.test/models";
		process.env.WORKER_APP_BASE_URL = "https://app.test";
		const { mirrorHas } = (await import(`${MIRROR}?t=${Math.random()}`)) as typeof import("../workers/ai-image-video/src/model-mirror.mjs");
		assert.equal(await mirrorHas("/repo/resolve/main/model.onnx"), true);
		assert.equal(tried.length, 2, "the bucket is tried first, then the proxy");
		assert.ok(tried[0].startsWith("https://bucket.test/models"));
		assert.ok(tried[1].startsWith("https://app.test/api/model-proxy"));
	} finally {
		globalThis.fetch = realFetch;
		delete process.env.HF_MIRROR_BASE;
		delete process.env.WORKER_APP_BASE_URL;
	}
});
