/**
 * Feature enablement: a weight that has not finished downloading is not enabled.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { imageRebuildDetected } from "../lib/fleet/capability-reset";
import {
	BUNDLE_FEATURE,
	jobClassFor,
	requiredMachineFeature,
} from "../lib/fleet/features";
import {
	featureEnablement,
	mergePrefetchHeartbeat,
	parsePrefetchDetail,
	reconcileWeightFeatures,
	weightFeatureStamps,
} from "../lib/fleet/prefetch-status";
import { recycleSkipReason } from "../lib/fleet/recycle-policy";
import { publicWorkerStatus } from "../lib/fleet/worker-status";
import { ALL_TOOLS } from "../lib/mcp/registry";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("worker_status, worker_prefetch, worker_recycle, and worker_use are server MCP tools", () => {
	const status = ALL_TOOLS.find((t) => t.name === "worker_status");
	const prefetch = ALL_TOOLS.find((t) => t.name === "worker_prefetch");
	const recycle = ALL_TOOLS.find((t) => t.name === "worker_recycle");
	const use = ALL_TOOLS.find((t) => t.name === "worker_use");
	assert.equal(status?.runtime, "server");
	assert.equal(prefetch?.runtime, "server");
	assert.equal(recycle?.runtime, "server");
	assert.equal(use?.runtime, "server");
	assert.equal(typeof status?.handler, "function");
	assert.equal(typeof prefetch?.handler, "function");
	assert.equal(typeof recycle?.handler, "function");
	assert.equal(typeof use?.handler, "function");
	assert.match(String(status?.description), /usable/);
	assert.match(String(recycle?.description), /sticky activeJobs/);
	assert.match(read("lib/mcp/registry.ts"), /workerTools/);
});

test("downloading is not enabled; pass and prefetch.done are", () => {
	assert.equal(
		featureEnablement("comfy_i2v", "unknown", {
			running: true,
			current: "wan-i2v-14b",
			done: ["trellis", "musetalk"],
			failed: [],
		}),
		"downloading",
	);
	assert.equal(
		featureEnablement("comfy_trellis", "unknown", {
			running: true,
			current: "wan-i2v-14b",
			done: ["trellis"],
			failed: [],
		}),
		"enabled",
	);
	assert.equal(
		featureEnablement("comfy_i2v", "pass", {
			running: true,
			current: "wan-t2v-14b",
			done: ["nsfw-384"],
			failed: [],
		}),
		"queued",
	);
	assert.equal(
		featureEnablement("comfy_i2v", "pass", {
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
			bundles: { "wan-i2v-14b": "ready" },
		}),
		"enabled",
	);
	assert.equal(
		featureEnablement("comfy_s2v", undefined, {
			running: true,
			current: "wan-i2v-14b",
			done: [],
			failed: [],
			queued: ["wan-s2v-14b"],
		}),
		"queued",
	);
	assert.equal(featureEnablement("comfy_t2v", "fail", null), "failed");
	assert.equal(
		featureEnablement("livestream", "pass", {
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
		}),
		"enabled",
	);
});

test("stale nodes-present pass is not pass after prefetch reconcile", () => {
	const features = reconcileWeightFeatures(
		{ comfy_i2v: "pass", nudenet: "pass", comfy_t2v: "unknown" },
		{
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
		},
	);
	assert.equal(features.comfy_i2v, "unknown");
	assert.equal(features.nudenet, "pass");
	assert.equal(features.comfy_t2v, "unknown");
});

test("each CPU sidecar bundle stamps its own feature", () => {
	// One flag for both bundles could not be right in either direction: the
	// nudity gate fails OPEN without nsfw-384, so a box carrying only
	// DINO/YOLOS must not read as having it, and a box carrying only NudeNet
	// must not lose the gate because the vision bundle never landed.
	const nudeOnly = {
		running: false,
		current: null,
		done: ["nsfw-384"],
		failed: [],
	};
	const visionOnly = {
		running: false,
		current: null,
		done: ["vision-index"],
		failed: [],
	};
	assert.equal(featureEnablement("nudenet", "unknown", nudeOnly), "enabled");
	assert.equal(
		featureEnablement("vision_index", "unknown", nudeOnly),
		"queued",
	);
	assert.equal(
		featureEnablement("vision_index", "unknown", visionOnly),
		"enabled",
	);
	assert.equal(featureEnablement("nudenet", "pass", visionOnly), "queued");

	// Stamps are per bundle, so a shared feature also produced two conflicting
	// rows and the last one written won.
	const rows = weightFeatureStamps(nudeOnly).filter(
		(r) => r.feature === "nudenet" || r.feature === "vision_index",
	);
	assert.deepEqual(
		rows.map((r) => [r.bundle, r.feature, r.status]),
		[
			["nsfw-384", "nudenet", "pass"],
			["vision-index", "vision_index", "unknown"],
		],
	);
});

test("a finished Comfy prefetch does not clear Qwen3-VL or the vision index", () => {
	const boot = {
		running: false,
		current: null,
		done: ["nsfw-384"],
		failed: ["qwen38-27b"],
		order: ["realesrgan", "qwen38-27b", "wan-i2v-14b"],
		bundles: {
			"nsfw-384": "ready",
			"qwen38-27b": "failed",
			"wan-i2v-14b": "pending",
		},
	};
	const features = reconcileWeightFeatures(
		{
			llm_qwen38_vision: "pass",
			vision_index: "pass",
			llm_qwen38: "pass",
			comfy_i2v: "pass",
		},
		boot,
	);
	assert.equal(features.llm_qwen38_vision, "pass");
	assert.equal(features.vision_index, "pass");
	assert.equal(features.llm_qwen38, "fail");
	assert.equal(features.comfy_i2v, "unknown");
});

test("sidecar tools gate on the bundle that carries the weights they load", () => {
	// Both of these ran under `nudenet` because it was the nearest sidecar flag,
	// so each one's availability tracked a detector it never opens.
	assert.equal(
		requiredMachineFeature("source_index_vision", []),
		"vision_index",
		"it loads DINOv2 + YOLOS from the vision-index bundle",
	);
	assert.equal(
		requiredMachineFeature("editor_compare_media", []),
		"face_compare",
		"it loads a face recognition model, which the box reports itself whichever bundle it came in",
	);
	// Still sidecar work: the compare must not be promoted into a
	// Comfy-interactive slot on the GPU.
	assert.equal(
		jobClassFor("editor_compare_media", {}, []),
		"chrome_background",
	);
});

test("two bundles claiming one feature is a loud error, not a dropped mapping", () => {
	// The inverse map is only correct while BUNDLE_FEATURE is one-to-one, and
	// Object.fromEntries hid a violation by keeping the last duplicate.
	const source = read("lib/fleet/prefetch-status.ts");
	assert.match(source, /function invertBundleFeature/);
	assert.match(source, /throw new Error/);
	assert.doesNotMatch(
		source,
		/FEATURE_TO_BUNDLE = Object\.fromEntries/,
		"the silent inversion is what shipped a wrong nudenet reading",
	);
	const byFeature = new Map<string, string[]>();
	for (const [bundle, feature] of Object.entries(BUNDLE_FEATURE)) {
		byFeature.set(feature, [...(byFeature.get(feature) ?? []), bundle]);
	}
	const shared = [...byFeature].filter(([, bundles]) => bundles.length > 1);
	assert.deepEqual(
		shared,
		[],
		`these features are backed by more than one bundle: ${JSON.stringify(shared)}`,
	);
	assert.equal(
		Object.keys(BUNDLE_FEATURE).length,
		new Set(Object.values(BUNDLE_FEATURE)).size,
	);
});

test("rebuild is an image-tag change; omitted tag does not wipe", () => {
	assert.equal(imageRebuildDetected("clore", "clore-sha-abc"), true);
	assert.equal(imageRebuildDetected("clore-sha-abc", "clore-sha-def"), true);
	assert.equal(imageRebuildDetected(null, "clore-sha-abc"), true);
	assert.equal(imageRebuildDetected("clore-sha-abc", "clore-sha-abc"), false);
	assert.equal(imageRebuildDetected("clore-sha-abc", ""), false);
	assert.equal(imageRebuildDetected("clore-sha-abc", null), false);
});

test("a feature that failed a run stays failed with its weights on disk", () => {
	const prefetch = { running: false, current: null, done: ["trellis"], failed: [] };
	assert.equal(featureEnablement("comfy_trellis", "fail", prefetch), "failed");
	assert.equal(featureEnablement("comfy_trellis", "pass", prefetch), "enabled");
	assert.equal(
		reconcileWeightFeatures({ comfy_trellis: "fail" }, prefetch).comfy_trellis,
		"fail",
	);
});

test("weight stamps only fire for bundles on disk or failed", () => {
	const rows = weightFeatureStamps({
		running: true,
		current: "qwen38-27b",
		done: ["nsfw-384", "wan-i2v-14b"],
		failed: ["wan-s2v-14b"],
		bundles: { "wan-t2v-14b": "ready" },
	});
	const byFeature = Object.fromEntries(rows.map((r) => [r.feature, r.status]));
	assert.equal(byFeature.nudenet, "pass");
	assert.equal(byFeature.comfy_i2v, "pass");
	assert.equal(byFeature.comfy_t2v, "pass");
	assert.equal(byFeature.comfy_s2v, "fail");
	assert.equal(byFeature.comfy_txt2img, "unknown");
	assert.equal(byFeature.comfy_image_edit, "unknown");
});

test("heartbeat prefetch merge keeps bundles already on disk", () => {
	const merged = mergePrefetchHeartbeat(
		{
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
			bundles: { "wan-i2v-14b": "ready", "nsfw-384": "ready" },
		},
		{
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
		},
	);
	assert.equal(
		(merged.bundles as Record<string, string>)["wan-i2v-14b"],
		"ready",
	);
	assert.equal(
		(merged.bundles as Record<string, string>)["qwen38-27b"],
		"downloading",
	);
});

test("recycle leftover Chrome while a waiting Comfy job occupies idle", () => {
	assert.equal(
		recycleSkipReason({ livestreamMode: "off", gpuMode: "idle" }, 1),
		null,
	);
	assert.equal(
		recycleSkipReason({ livestreamMode: "off", gpuMode: "chrome" }, 1),
		"occupying",
	);
	assert.equal(
		recycleSkipReason({ livestreamMode: "off", gpuMode: "chrome" }, 1, {
			instanceScoped: true,
		}),
		null,
	);
	assert.equal(
		recycleSkipReason({ livestreamMode: "off", gpuMode: "comfy" }, 1, {
			instanceScoped: true,
		}),
		"occupying",
	);
	assert.equal(
		recycleSkipReason({ livestreamMode: "live", gpuMode: "idle" }, 0),
		"livestreamMode=live",
	);
	assert.equal(
		recycleSkipReason({ livestreamMode: "off", gpuMode: "llm" }, 0),
		"gpuMode=llm",
	);
});

test("publicWorkerStatus strips nothing sensitive and lists closed bundles", () => {
	const row = publicWorkerStatus(
		{
			instanceId: "clore-1",
			provider: "clore",
			status: "ready",
			enabled: true,
			gpuMode: "idle",
			gpuModel: "RTX 3090 Ti",
			vramGb: 24,
			imageTag: "clore-sha-test",
			lastSeenAt: 1,
			livestreamMode: "off",
			features: { comfy_trellis: "pass", comfy_i2v: "unknown" },
		},
		parsePrefetchDetail({
			running: true,
			current: "wan-i2v-14b",
			done: ["trellis"],
			failed: [],
		}),
	);
	assert.equal(row.instanceId, "clore-1");
	assert.equal(row.usable, true);
	assert.equal(row.dedicated, false);
	assert.ok(row.activity);
	assert.ok(!("controlToken" in row));
	assert.ok(!("controlUrl" in row));
	const mesh = row.features.find((f) => f.id === "comfy_trellis");
	const walk = row.features.find((f) => f.id === "comfy_i2v");
	const hv = row.features.find((f) => f.id === "comfy_s2v");
	assert.equal(mesh?.state, "enabled");
	assert.equal(walk?.state, "downloading");
	assert.equal(hv?.state, "queued");
	const stale = publicWorkerStatus(
		{
			instanceId: "clore-2",
			provider: "clore",
			status: "ready",
			enabled: true,
			gpuMode: "idle",
			gpuModel: "RTX 3090 Ti",
			vramGb: 24,
			imageTag: "clore-sha-test",
			lastSeenAt: 1,
			livestreamMode: "off",
			features: { comfy_i2v: "pass" },
		},
		parsePrefetchDetail({
			running: true,
			current: "qwen38-27b",
			done: ["nsfw-384"],
			failed: [],
		}),
	);
	assert.equal(
		stale.features.find((f) => f.id === "comfy_i2v")?.state,
		"queued",
	);
});
