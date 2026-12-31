/**
 * Editor boxes are told apart by family and tier, not by tag prefix. A row
 * from before the family column still classifies through its tag.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	browserEditorReplicaInsert,
	editorTier,
	isEditorFamily,
	isFullEditor,
	isLightEditor,
	isVisionFamily,
	readyBrowserEditor,
} from "../lib/fleet/browser-editor-replica";
import { pendingScansForMachine } from "../lib/fleet/pending-scan";
import type { MachineView } from "../lib/fleet/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const now = 1_800_000_000_000;

function machine(over: Partial<MachineView>): MachineView {
	return {
		instanceId: "m",
		provider: "clore",
		status: "ready",
		enabled: true,
		controlUrl: "https://m.example",
		controlToken: "t",
		maxContexts: 2,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: now,
		priceUsdPerHour: 0.1,
		gpuModel: "RTX 3060",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 12,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: null,
		commissionSeconds: null,
		spot: false,
		appVersion: null,
		notes: null,
		imageTag: "browser-editor",
		...over,
	} as MachineView;
}

test("tier: reported first, then the light tag, then the proven model, then the 9B", () => {
	assert.equal(editorTier(machine({ llmTier: "qwen4b", features: { llm_qwen9b: "pass" } })), "qwen4b");
	assert.equal(
		editorTier(machine({ imageTag: "browser-editor-light", features: { llm_qwen9b: "pass" } })),
		"gemma270m",
		"the pre-merge light image cannot run the 9B whatever a stale row says",
	);
	assert.equal(editorTier(machine({ features: { llm_qwen4b: "pass" } })), "qwen4b");
	assert.equal(editorTier(machine({ features: { llm_gemma270m: "pass" } })), "gemma270m");
	assert.equal(editorTier(machine({ imageTag: "browser-editor-sha-d0fdd00" })), "qwen9b");
	assert.equal(editorTier(machine({ imageTag: "clore-sha-aa60818" })), null);
	assert.equal(editorTier(machine({ imageTag: "browser-editor-vision" })), null);
});

test("family column beats a wrong tag; the tag still classifies older rows", () => {
	const mislabeled = machine({ imageTag: "clore-sha-aa60818", imageFamily: "browser-editor" });
	assert.ok(isEditorFamily(mislabeled), "an editor box rented with the Comfy pin's tag is still an editor");
	assert.ok(isFullEditor(mislabeled));
	assert.ok(!isVisionFamily(mislabeled));
	assert.ok(isVisionFamily(machine({ imageTag: "browser-editor-vision-sha-1234567" })));
	assert.ok(isVisionFamily(machine({ imageTag: "clore", imageFamily: "vision" })));
	assert.ok(!isEditorFamily(machine({ imageTag: "browser-editor-vision" })), "the vision image never edits");
	assert.ok(isLightEditor(machine({ imageTag: "browser-editor-light" })));
	assert.ok(isLightEditor(machine({ llmTier: "gemma270m" })));
	assert.ok(!isFullEditor(machine({ llmTier: "gemma270m" })));
	assert.ok(isFullEditor(machine({ llmTier: "qwen4b", features: { llm_qwen4b: "pass" } })));
	assert.ok(!isEditorFamily(machine({ imageTag: "lightning-gpu" })));
});

test("the best ready editor is the 9B, then the 4B, then Gemma", () => {
	const gemma = machine({ instanceId: "g", llmTier: "gemma270m", features: { llm_gemma270m: "pass" } });
	const four = machine({ instanceId: "4", llmTier: "qwen4b", features: { llm_qwen4b: "pass" } });
	const nine = machine({ instanceId: "9", llmTier: "qwen9b", features: { llm_qwen9b: "pass" } });
	const vision = machine({ instanceId: "v", imageTag: "browser-editor-vision", features: { llm_qwen9b: "pass" } });
	assert.equal(readyBrowserEditor([gemma, four, nine, vision], now)?.instanceId, "9");
	assert.equal(readyBrowserEditor([gemma, four, vision], now)?.instanceId, "4");
	assert.equal(readyBrowserEditor([gemma, vision], now)?.instanceId, "g");
	assert.equal(readyBrowserEditor([vision], now), null);
	// A 4B box whose model has not loaded is not ready.
	assert.equal(readyBrowserEditor([machine({ llmTier: "qwen4b" })], now), null);
});

test("pending scans follow family and tier, not the tag", () => {
	const full = pendingScansForMachine({ imageTag: "clore-sha-aa60818", imageFamily: "browser-editor", llmTier: "qwen9b" });
	assert.equal(full.length, 4);
	assert.equal(full[3]?.kind, "editor");
	const four = pendingScansForMachine({ imageTag: "browser-editor", llmTier: "qwen4b" });
	assert.equal(four.length, 4, "the 4B tier takes language and the vision backup like the 9B");
	// The light tier also sees clip ideas and social copy, for the ones a HighLevel workflow's key answers.
	const light = [{ kind: "tools", tools: ["generate_social_meta", "clip_generate_ideas"] }, { kind: "editor" }];
	assert.deepEqual(pendingScansForMachine({ imageTag: "browser-editor", llmTier: "gemma270m" }), light);
	assert.deepEqual(pendingScansForMachine({ imageTag: "browser-editor-light" }), light);
	const vision = pendingScansForMachine({ imageTag: "browser-editor-sha-1", imageFamily: "vision" });
	assert.equal(vision.length, 1);
	assert.ok(vision.every((s) => s.kind === "tools"));
	const comfy = pendingScansForMachine({ imageTag: "ai-image-video-sha-1234567" });
	assert.equal(comfy.length, 1);
	assert.ok(comfy[0]?.kind === "tools" && comfy[0].tools.includes("editor_generate_image"));
	assert.deepEqual(pendingScansForMachine({ imageTag: "transcribe" }).length, 1);
	assert.deepEqual(pendingScansForMachine({ imageTag: null }), [{ kind: "all" }]);
	assert.equal(pendingScansForMachine({ imageTag: "own-gpu" }).length, 1, "an own GPU machine scans its Comfy tools only");
});

test("the first heartbeat inserts editor and vision rows with their family", () => {
	const editor = browserEditorReplicaInsert("clore-abc", "browser-editor-sha-d0fdd00", "2026-11-03T00:00:00Z", 32);
	assert.equal(editor?.image_family, "browser-editor");
	assert.equal(editor?.provider, "clore");
	assert.equal(editor?.notes, "browser video editor");
	const vision = browserEditorReplicaInsert("salad-1", "vision-sha-1234567", "2026-11-03T00:00:00Z", 16, "vision");
	assert.equal(vision?.image_family, "vision");
	assert.equal(vision?.provider, "salad");
	assert.equal(vision?.notes, "vision replica");
	const legacyVision = browserEditorReplicaInsert("salad-2", "browser-editor-vision", "2026-11-03T00:00:00Z", 16);
	assert.equal(legacyVision?.image_family, "vision");
	assert.equal(browserEditorReplicaInsert("clore-x", "clore-sha-aa60818", "2026-11-03T00:00:00Z", 32), null);
	assert.equal(
		browserEditorReplicaInsert("clore-y", "clore-sha-aa60818", "2026-11-03T00:00:00Z", 32, "browser-editor")?.image_family,
		"browser-editor",
		"the reported family wins over the Comfy tag",
	);
});

test("scheduler, heartbeat and the pending route read family and tier, not tag prefixes", () => {
	const scheduler = read("lib/fleet/scheduler.ts");
	for (const legacy of ["isQwen9bEditorTag", "isLightBrowserEditorTag", "isVisionBrowserEditorTag", "isBrowserEditorImageTag"]) {
		assert.ok(!scheduler.includes(legacy), `scheduler still calls ${legacy}`);
	}
	for (const file of [
		"lib/fleet/editor-vision-fallback.ts",
		"lib/fleet/transcribe-replica.ts",
		"lib/fleet/activity.ts",
		"lib/fleet/qwen9-chat.ts",
		"lib/mcp/ai-load-plan.ts",
		"lib/mcp/relay.ts",
		"lib/translate/on-fleet.ts",
	]) {
		const src = read(file);
		assert.ok(!/is(Qwen9bEditor|LightBrowserEditor|VisionBrowserEditor|BrowserEditorImage)Tag\(/.test(src), `${file} still matches a tag prefix`);
	}
	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.match(heartbeat, /const visionEditor = hbFamily === "vision"/);
	assert.match(heartbeat, /feature: "llm_qwen4b"/);
	assert.match(heartbeat, /browserEditorReplicaInsert\(instanceId, imageTag, nowIso, ramGb, hbFamily\)/);
	assert.match(heartbeat, /select\(`status, image_tag, image_family, notes, enabled, /);
	const route = read("app/api/worker/pending/route.ts");
	assert.match(route, /imageFamily = parseImageFamily\(imageRow\?\.image_family\);\s*llmTier = \(imageRow\?\.llm_tier as string \| null\) \?\? null;/);
	assert.match(route, /pendingScansForMachine\(/);
	assert.match(read("lib/fleet/features.ts"), /"llm_qwen4b"/);
	// The box reports its tier and readiness names family and tier.
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /params\.set\("llmTier", config\.llmTier\)/);
	assert.match(read("workers/ai-image-video/src/config.mjs"), /WORKER_LLM_TIER/);
	assert.match(read("workers/ai-image-video/src/rest.mjs"), /tier: config\.llmTier \|\| null/);
});
