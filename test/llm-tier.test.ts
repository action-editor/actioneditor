import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	LLM_TIERS,
	QWEN4B_MIN_VRAM_MIB,
	QWEN9B_MIN_VRAM_MIB,
	parseLlmTier,
	parseVramMiB,
	pickLlmTier,
	readStoredLlmTier,
	readStoredLlmTierRecord,
	resolveLlmTier,
	tierTextModel,
	writeStoredLlmTier,
} from "../workers/ai-image-video/src/llm-tier.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the rule: VRAM and shader-f16 pick the tier", () => {
	assert.deepEqual(LLM_TIERS, ["qwen9b", "qwen4b", "gemma270m"]);
	assert.equal(QWEN9B_MIN_VRAM_MIB, 10240);
	assert.equal(QWEN4B_MIN_VRAM_MIB, 6144);
	const f16 = { adapterOk: true, shaderF16: true };
	assert.equal(pickLlmTier({ vramMiB: 12288, ...f16 }), "qwen9b", "3060 12 GB");
	assert.equal(pickLlmTier({ vramMiB: 24576, ...f16 }), "qwen9b", "3090");
	assert.equal(pickLlmTier({ vramMiB: 10240, ...f16 }), "qwen9b", "at the floor");
	assert.equal(pickLlmTier({ vramMiB: 8192, ...f16 }), "qwen4b", "8 GB card");
	assert.equal(pickLlmTier({ vramMiB: 6144, ...f16 }), "qwen4b");
	assert.equal(pickLlmTier({ vramMiB: 6000, ...f16 }), "gemma270m");
	assert.equal(pickLlmTier({ vramMiB: 4096, ...f16 }), "gemma270m");
	assert.equal(pickLlmTier({ vramMiB: 12288, adapterOk: true, shaderF16: false }), "gemma270m", "q4f16 needs shader-f16");
	assert.equal(pickLlmTier({ vramMiB: 12288, adapterOk: false, shaderF16: true }), "gemma270m", "no adapter");
	assert.equal(pickLlmTier({ vramMiB: 12288, adapterOk: null, shaderF16: null }), "gemma270m", "unknown is not a pass");
	assert.equal(pickLlmTier({ vramMiB: 0, ...f16 }), "gemma270m");
	assert.equal(pickLlmTier({ vramMiB: Number.NaN, ...f16 }), "gemma270m");
});

test("tier names and nvidia-smi output parse strictly", () => {
	assert.equal(parseLlmTier("qwen9b"), "qwen9b");
	assert.equal(parseLlmTier(" QWEN4B "), "qwen4b");
	assert.equal(parseLlmTier("gemma270m"), "gemma270m");
	assert.equal(parseLlmTier("light"), null);
	assert.equal(parseLlmTier(""), null);
	assert.equal(parseLlmTier(undefined), null);
	assert.equal(parseVramMiB("12288\n"), 12288);
	assert.equal(parseVramMiB("8192\n8192\n"), 8192, "first GPU");
	assert.equal(parseVramMiB(""), 0);
	assert.equal(parseVramMiB("No devices were found"), 0);
	assert.equal(tierTextModel("qwen9b"), "Qwen3.5-9B-q4f16_1-MLC");
	assert.equal(tierTextModel("qwen4b"), "Qwen3.5-4B-q4f16_1-MLC");
	assert.equal(tierTextModel("gemma270m"), "qwen3-0.6b");
	assert.equal(tierTextModel(null), "qwen3-0.6b");
});

test("resolveLlmTier probes, pins through the env, and remembers", () => {
	const dir = mkdtempSync(join(tmpdir(), "llm-tier-"));
	const file = join(dir, "llm-tier.json");
	try {
		const pass = { status: "pass", adapter: { shaderF16: true, vendor: "nvidia" } };
		const probed = resolveLlmTier({ env: {}, gate: pass, vramMiB: 12288, file, now: () => 1_700_000_000_000 });
		assert.equal(probed.tier, "qwen9b");
		assert.equal(probed.source, "probe");
		assert.equal(probed.shaderF16, true);
		assert.equal(readStoredLlmTier(file), "qwen9b");
		assert.equal(readStoredLlmTierRecord(file)?.vramMiB, 12288);
		assert.equal(readStoredLlmTierRecord(file)?.at, "2023-11-14T22:13:20.000Z");

		const eight = resolveLlmTier({ env: {}, gate: pass, vramMiB: 8192, file });
		assert.equal(eight.tier, "qwen4b");
		assert.equal(readStoredLlmTier(file), "qwen4b", "the file follows the latest probe");

		const failed = resolveLlmTier({ env: {}, gate: { status: "fail", adapter: null }, vramMiB: 12288, file });
		assert.equal(failed.tier, "gemma270m", "a failed gate is the 0.6B tier until the heal passes");
		assert.equal(failed.adapterOk, false);
		assert.equal(failed.gateStatus, "fail");

		const noF16 = resolveLlmTier({ env: {}, gate: { status: "pass", adapter: { shaderF16: false } }, vramMiB: 12288, file });
		assert.equal(noF16.tier, "gemma270m");

		const pinned = resolveLlmTier({ env: { WORKER_LLM_TIER: "qwen4b" }, gate: pass, vramMiB: 24576, file });
		assert.equal(pinned.tier, "qwen4b");
		assert.equal(pinned.source, "env");
		assert.equal(readStoredLlmTier(file), "qwen4b");
		const badPin = resolveLlmTier({ env: { WORKER_LLM_TIER: "light" }, gate: pass, vramMiB: 24576, file });
		assert.equal(badPin.tier, "qwen9b", "an unknown pin is ignored");
		assert.equal(badPin.source, "probe");

		writeFileSync(file, "not json", "utf8");
		assert.equal(readStoredLlmTier(file), null);
		writeFileSync(file, JSON.stringify({ tier: "huge" }), "utf8");
		assert.equal(readStoredLlmTier(file), null);
		assert.equal(readStoredLlmTier(join(dir, "missing.json")), null);
		assert.equal(writeStoredLlmTier({ tier: "qwen9b" }, join(dir, "sub", "deep", "t.json")), true);
		assert.equal(readStoredLlmTier(join(dir, "sub", "deep", "t.json")), "qwen9b");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the box reads the stored tier at boot, the controller probes, and a tier change re-runs the payload", () => {
	const config = read("workers/ai-image-video/src/config.mjs");
	assert.match(config, /import \{ parseLlmTier, readStoredLlmTier \} from "\.\/llm-tier\.mjs";/);
	assert.match(config, /parseLlmTier\(process\.env\.WORKER_LLM_TIER\) \?\? readStoredLlmTier\(\) \?\? "qwen9b"/);
	assert.match(config, /legacyLightImage: IMAGE_FAMILY === "browser-editor" && IMAGE_TAG\.startsWith\("browser-editor-light"\)/);
	assert.doesNotMatch(config, /browserEditorLight:/);
	assert.match(config, /browserEditor: IMAGE_FAMILY === "browser-editor",/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /import \{ resolveLlmTier \} from "\.\/llm-tier\.mjs";/);
	assert.match(controller, /const gate = await whenGpuGateSettled\(\);\n\tconst result = resolveLlmTier\(\{ gate, env: process\.env \}\);/);
	assert.match(controller, /config\.llmTier = result\.tier;/);
	assert.match(controller, /void probeEditorTier\("boot"\)\.then\(\(\) => startImagePayload\(\)\);/);
	assert.match(controller, /startEditorTierWatch\(\);/);
	assert.match(controller, /if \(tier !== before\) startImagePayload\(\);/);
	assert.match(controller, /startImagePayloadLoop\(\{ family: config\.family, tier: config\.llmTier \}\)/);
	const loop = read("workers/ai-image-video/src/image-payload.mjs");
	assert.match(loop, /if \(opts\.tier\) env\.WORKER_LLM_TIER = opts\.tier;/);
	assert.match(loop, /WORKER_IMAGE_FAMILY: opts\.family/);
	// Heartbeat: one flag per tier; the app stamps llm_qwen4b from "qwen4".
	assert.match(controller, /config\.llmTier === "qwen9b" \? "qwen9" : config\.llmTier === "qwen4b" \? "qwen4" : "llmLight"/);
	assert.doesNotMatch(controller, /browserEditorLight/);
	assert.match(read("lib/fleet/worker-heartbeat.ts"), /const qwen4 = p\.get\("qwen4"\);/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /family: config\.family,\n\t\t\t\ttier: config\.llmTier,/);
	assert.doesNotMatch(rest, /browserEditorLight/);
	assert.doesNotMatch(rest, /kind: config\.browserEditorVision/);
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(pool, /import \{ nvidiaVramMiB, tierTextModel \} from "\.\/llm-tier\.mjs";/);
	assert.match(pool, /textModel: config\.browserEditor\n\t\t\t\t\t\t\? tierTextModel\(config\.llmTier\)/);
	assert.match(pool, /if \(vramMiB > 0\) window\.__workerVramMiB = vramMiB;/);
	assert.doesNotMatch(pool, /browserEditorLight/);
	const page = read("app/(embeds)/worker/worker-boot.tsx");
	assert.match(page, /primary === "Qwen3\.5-4B-q4f16_1-MLC" \|\| primary === "Qwen3\.5-9B-q4f16_1-MLC"/);
	assert.match(page, /configureBudget\(\{ vramBudgetOverride: Math\.round\(vramMiB \* 0\.8\) \* 1024 \* 1024 \}\)/);
	// The catalog knows both WebLLM builds.
	const catalog = read("lib/llm/backends/model-catalog.ts");
	assert.match(catalog, /Qwen3\.5-4B-q4f16_1-MLC/);
	assert.match(catalog, /Qwen3\.5-9B-q4f16_1-MLC/);
	// The gate exposes the adapter the probe reads.
	assert.match(read("workers/ai-image-video/src/gpu-gate.mjs"), /state\.adapter = report\.details\?\.adapter \?\? null;/);
	assert.match(read("workers/ai-image-video/scripts/gpu-selftest.mjs"), /shaderF16: !!adapter\.features\?\.has\("shader-f16"\)/);
});
