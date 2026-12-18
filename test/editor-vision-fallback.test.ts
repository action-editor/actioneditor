/**
 * The browser-editor box's Chrome is the backup for every vision job
 * (lib/fleet/editor-vision-fallback.ts): a job nobody claimed in 45 s runs
 * there while no vision replica answers it idle, or spills there after three
 * minutes when every replica is busy. The ai-image-video box never takes one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	boxAnswersVisionJob,
	EDITOR_VISION_GRACE_MS,
	EDITOR_VISION_SPILL_MS,
	EDITOR_VISION_STAMP,
	EDITOR_VISION_TOOLS,
	editorChromeSees,
	editorVisionCapable,
	editorVisionLive,
	editorVisionStamp,
	editorVisionStampedFor,
	qwenVisionUp,
	segmentBoxLive,
	segmentBoxSees,
	shouldStampEditorVision,
	stripEditorVisionStamp,
	textEmbedBoxLive,
	textEmbedBoxSees,
} from "../lib/fleet/editor-vision-fallback";
import { jobClassFor, requiredMachineFeature } from "../lib/fleet/features";
import { pendingScansForMachine } from "../lib/fleet/pending-scan";
import { assignForInstance } from "../lib/fleet/scheduler";
import type { MachineView, PendingJob } from "../lib/fleet/types";
import { tabVisionFallbackArgs } from "../lib/mcp/vision-fallback";
import { boxRunnerView } from "../lib/media/search/visual-runner";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		providerServerId: "1",
		status: "ready",
		enabled: true,
		controlUrl: "https://m1.example",
		controlToken: "t",
		maxContexts: 3,
		gpuMode: "chrome",
		contexts: 0,
		lastSeenAt: Date.now(),
		priceUsdPerHour: 1,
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
		commissionedAt: Date.now(),
		commissionSeconds: 600,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

const editor = () =>
	machine({
		instanceId: "clore-editor",
		imageTag: "browser-editor-sha-d0fdd00",
		imageFamily: "browser-editor",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass", webgpu_f16: "pass" },
	});
const editor4b = () =>
	machine({
		instanceId: "clore-editor-4b",
		imageTag: "browser-editor-sha-d0fdd00",
		imageFamily: "browser-editor",
		llmTier: "qwen4b",
		vramGb: 8,
		features: { llm_qwen4b: "pass", webgpu_adapter: "pass" },
	});
const gemma = () =>
	machine({
		instanceId: "clore-gemma",
		imageTag: "browser-editor-sha-d0fdd00",
		imageFamily: "browser-editor",
		llmTier: "gemma270m",
		vramGb: 4,
		features: { llm_gemma270m: "pass", webgpu_adapter: "pass" },
	});
const vision = () =>
	machine({
		instanceId: "salad-vision",
		provider: "salad",
		imageTag: "vision-sha-d0fdd00",
		imageFamily: "vision",
		gpuMode: "llm",
		features: { llm_qwen38_vision: "pass", vision_index: "pass", segments_clip: "pass" },
	});
/** A replica on an image from before the CLIP files were baked in. */
const visionOldImage = (): MachineView => ({ ...vision(), features: { llm_qwen38_vision: "pass", vision_index: "pass" } });
const comfy = () =>
	machine({
		instanceId: "clore-3090",
		imageTag: "ai-image-video-sha-d09d3de",
		imageFamily: "ai-image-video",
		gpuMode: "idle",
		vramGb: 24,
		features: { comfy_install: "pass", comfy_i2v: "pass", comfy_talking_scene: "pass", face_compare: "pass", webgpu_adapter: "pass", llm_qwen38: "pass" },
	});

function job(tool: string, ageMs: number, args: Record<string, unknown> = {}, now = Date.now()): PendingJob {
	const base: Record<string, unknown> =
		tool === "media_understand"
			? { mode: "describe", videoUrl: "https://cdn.example/clip.mp4" }
			: tool === "source_search_vision"
				? { provider: "Supabase", fileId: "f", query: "a red car" }
				: tool === "editor_compare_media"
					? { images: ["a"] }
					: tool === "queue_qc_render"
						? { videoUrl: "x" }
						: { files: [{ provider: "Supabase", fileId: "f" }] };
	return { id: `${tool}-1`, userId: "owner", tool, args: { ...base, ...args }, createdAt: now - ageMs };
}

const past = EDITOR_VISION_GRACE_MS + 1_000;

/** Chrome embeds a search only with CLIP: the seven-tool loops search CLIP windows. */
const chromeJob = (tool: string, ageMs: number, args: Record<string, unknown> = {}, now = Date.now()) =>
	job(tool, ageMs, tool === "source_search_vision" ? { model: "clip_vit_b32", ...args } : args, now);

test("the nine tools, one stamp, and the two older names read for one release", () => {
	assert.deepEqual([...EDITOR_VISION_TOOLS], [
		"media_understand",
		"queue_qc_render",
		"editor_compare_media",
		"source_index_moments",
		"source_index_vision",
		"source_index_segments",
		"source_search_vision",
		"source_embed_cards",
		"source_index_speakers",
	]);
	assert.equal(EDITOR_VISION_STAMP, "__editorVision");
	assert.equal(editorVisionStamp({ __editorVision: "a" }), "a");
	assert.equal(editorVisionStamp({ __chromeIndex: "b" }), "b");
	assert.equal(editorVisionStamp({ __chromeUnderstand: "c" }), "c");
	assert.equal(editorVisionStamp({ __editorVision: "a", __chromeIndex: "b" }), "a", "the new name wins");
	assert.equal(editorVisionStamp({}), null);
	const box = editor();
	for (const tool of EDITOR_VISION_TOOLS) {
		assert.equal(editorVisionStampedFor(box, { tool, args: { __editorVision: box.instanceId } }), true, tool);
		assert.equal(editorVisionStampedFor(box, { tool, args: { __chromeUnderstand: box.instanceId } }), true, `${tool} legacy`);
		assert.equal(editorVisionStampedFor(box, { tool, args: { __editorVision: "other" } }), false);
	}
	assert.equal(editorVisionStampedFor(box, { tool: "editor_begin", args: { __editorVision: box.instanceId } }), false);
	assert.deepEqual(stripEditorVisionStamp({ a: 1, __editorVision: "x", __chromeIndex: "y", __chromeUnderstand: "z" }), { a: 1 });
	// The tab fallback strips all three too.
	assert.ok(!("__editorVision" in tabVisionFallbackArgs({ __editorVision: "x", __chromeIndex: "y" })));
});

test("only a ready full editor (9B or 4B) with WebGPU sees; a Gemma box, a vision replica and the 3090 do not", () => {
	assert.equal(editorChromeSees(editor()), true);
	assert.equal(editorChromeSees(editor4b()), true);
	assert.equal(editorChromeSees(gemma()), false, "no room beside Gemma for the models");
	assert.equal(editorChromeSees(vision()), false);
	assert.equal(editorChromeSees(comfy()), false);
	assert.equal(editorChromeSees({ ...editor(), features: { llm_qwen9b: "pass" } }), false, "no WebGPU adapter");
	assert.equal(editorChromeSees({ ...editor(), gpuMode: "llm" }), false);
	assert.equal(editorChromeSees({ ...editor(), gpuMode: "comfy" }), false);
	assert.equal(editorChromeSees({ ...editor(), enabled: false }), false);
	assert.equal(editorChromeSees({ ...editor(), status: "warming" }), false);
	const now = Date.now();
	assert.equal(editorVisionLive([editor(), comfy()], now), true);
	assert.equal(editorVisionLive([{ ...editor(), lastSeenAt: now - 120_000 }], now), false);
	assert.equal(editorVisionLive([gemma(), comfy()], now), false);
});

test("every tool has a handler on the editor; a media_understand must be a tab mode or a scene timeline", () => {
	for (const tool of EDITOR_VISION_TOOLS) {
		if (tool === "media_understand") continue;
		assert.equal(editorVisionCapable(chromeJob(tool, 0)), true, tool);
	}
	// Every sentence search is CLIP, which Chrome embeds: none is left out.
	assert.equal(editorVisionCapable(job("source_search_vision", 0)), true);
	assert.equal(editorVisionCapable(job("source_search_vision", 0, { model: "clip_vit_b32" })), true);
	for (const mode of ["describe", "ask", "compare", "objects", "ocr"]) {
		assert.equal(editorVisionCapable(job("media_understand", 0, { mode })), true, mode);
	}
	assert.equal(editorVisionCapable(job("media_understand", 0, { mode: undefined })), true, "mode defaults to describe");
	assert.equal(editorVisionCapable(job("media_understand", 0, { clipTimeline: true })), true, "a scene timeline");
	assert.equal(editorVisionCapable({ tool: "editor_begin", args: {} }), false);
	assert.equal(editorVisionCapable({ tool: "source_transcribe", args: {} }), false);
});

test("who answers a job: Qwen3-VL, the index set, the CLIP files, a face recognition model", () => {
	const now = Date.now();
	assert.equal(qwenVisionUp([editor(), comfy()], now), false, "a 3090 with the text bundle only");
	assert.equal(qwenVisionUp([editor(), vision()], now), true);
	assert.equal(qwenVisionUp([editor(), { ...vision(), enabled: false }], now), false, "cordoned");
	assert.equal(qwenVisionUp([editor(), { ...vision(), lastSeenAt: now - 120_000 }], now), false, "gone");
	assert.equal(qwenVisionUp([editor(), { ...comfy(), features: { llm_qwen38_vision: "pass" } }], now), true, "the Clore fallback with the bundle");
	for (const tool of ["media_understand", "queue_qc_render", "source_index_moments"]) {
		assert.equal(boxAnswersVisionJob(job(tool, 0), [editor(), vision()], now), true, tool);
		assert.equal(boxAnswersVisionJob(job(tool, 0), [editor(), comfy()], now), false, `${tool}: a Comfy box has no Qwen3-VL`);
	}
	for (const tool of ["source_index_vision", "source_index_segments", "source_search_vision"]) {
		assert.equal(boxAnswersVisionJob(job(tool, 0), [editor(), vision()], now), true, tool);
		assert.equal(boxAnswersVisionJob(job(tool, 0), [editor(), comfy()], now), false, `${tool}: no index weights on a 3090`);
	}
	assert.equal(boxAnswersVisionJob(job("editor_compare_media", 0), [editor(), comfy()], now), true, "a box with a face recognition model scores a compare");
	const noModel = { ...comfy(), features: { comfy_install: "pass", comfy_talking_scene: "pass" } } as ReturnType<typeof comfy>;
	assert.equal(boxAnswersVisionJob(job("editor_compare_media", 0), [editor(), noModel], now), false, "the MuseTalk bundle by itself does not");
	assert.equal(boxAnswersVisionJob(job("editor_compare_media", 0), [editor(), vision()], now), false, "a replica that does not report the model takes no compare");
	// Sentence windows and their search go to a box that reports the CLIP
	// files. A replica on an older image keeps the rest of the index and is
	// never given these two.
	assert.equal(segmentBoxSees(vision()), true);
	assert.equal(segmentBoxSees(visionOldImage()), false);
	assert.equal(segmentBoxSees({ ...editor(), features: { ...editor().features, segments_clip: "pass" } }), true, "a 3060 editor box with the files");
	assert.equal(segmentBoxLive([editor(), visionOldImage()], now), false);
	assert.equal(segmentBoxLive([editor(), vision()], now), true);
	assert.equal(segmentBoxLive([{ ...vision(), lastSeenAt: now - 120_000 }], now), false, "gone");
	for (const tool of ["source_index_segments", "source_search_vision"]) {
		assert.equal(boxAnswersVisionJob(job(tool, 0), [editor(), visionOldImage()], now), false, `${tool}: an older image`);
		assert.equal(boxAnswersVisionJob(job(tool, 0, { model: "clip_vit_b32" }), [editor(), vision()], now), true, tool);
	}
	assert.equal(boxAnswersVisionJob(job("source_index_vision", 0), [editor(), visionOldImage()], now), true, "the rest of the index is unchanged");
	// Card meaning vectors go to a box that reports the bge-small files
	// (text_embed). The CLIP files are not the text model: a replica on an
	// image from before it keeps everything else and is never given cards.
	const withText = (m: MachineView): MachineView => ({ ...m, features: { ...m.features, text_embed: "pass" } });
	assert.equal(textEmbedBoxSees(vision()), false);
	assert.equal(textEmbedBoxSees(withText(vision())), true);
	assert.equal(textEmbedBoxSees({ ...vision(), features: { ...vision().features, text_embed: "fail" } }), false, "files missing");
	assert.equal(textEmbedBoxSees(withText(editor())), true, "any box that reports the files");
	assert.equal(textEmbedBoxLive([editor(), vision()], now), false);
	assert.equal(textEmbedBoxLive([editor(), withText(vision())], now), true);
	assert.equal(textEmbedBoxLive([{ ...withText(vision()), lastSeenAt: now - 120_000 }], now), false, "gone");
	assert.equal(textEmbedBoxLive([{ ...withText(vision()), enabled: false }], now), false, "cordoned");
	assert.equal(boxAnswersVisionJob(job("source_embed_cards", 0), [editor(), vision()], now), false, "an image from before the text model");
	assert.equal(boxAnswersVisionJob(job("source_embed_cards", 0), [editor(), withText(vision())], now), true);
	assert.equal(boxAnswersVisionJob(job("source_embed_cards", 0), [editor(), comfy()], now), false, "no text model on a 3090");
	assert.equal(boxAnswersVisionJob(job("source_index_segments", 0, { model: "clip_vit_b32" }), [editor(), withText(visionOldImage())], now), false, "the text model is not the CLIP files");
});

test("all seven tools stamp after the 45 s grace while no replica answers; never before; never on the 3090", () => {
	const now = Date.now();
	const box = editor();
	const fleet = [box, comfy()];
	for (const tool of EDITOR_VISION_TOOLS) {
		const machines = tool === "editor_compare_media" ? [box] : fleet;
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, EDITOR_VISION_GRACE_MS - 1_000, {}, now), machines, now }), false, `${tool} inside grace`);
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, EDITOR_VISION_GRACE_MS, {}, now), machines, now }), true, `${tool} at grace`);
		// Tab-first and sidecar copies alike.
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, past, { __browserIndex: true }, now), machines, now }), true, `${tool} tab-first`);
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, past, { __sidecarJob: true }, now), machines, now }), true, `${tool} sidecar`);
		// Already ours, pinned elsewhere, or no id: no stamp.
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, past, { __editorVision: box.instanceId }, now), machines, now }), false, `${tool} ours`);
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, past, { __chromeUnderstand: box.instanceId }, now), machines, now }), false, `${tool} ours (legacy)`);
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, past, { __instanceId: "salad-vision" }, now), machines, now }), false, `${tool} pinned`);
		assert.equal(shouldStampEditorVision({ machine: box, job: chromeJob(tool, past, { instanceId: "salad-vision" }, now), machines, now }), false, `${tool} pinned (instanceId)`);
		assert.equal(shouldStampEditorVision({ machine: box, job: { ...chromeJob(tool, past, {}, now), id: undefined }, machines, now }), false, `${tool} no id`);
		assert.equal(shouldStampEditorVision({ machine: comfy(), job: chromeJob(tool, past, {}, now), machines, now }), false, `${tool} on the 3090`);
		assert.equal(shouldStampEditorVision({ machine: gemma(), job: chromeJob(tool, past, {}, now), machines: [gemma()], now }), false, `${tool} on a Gemma box`);
	}
	// A sentence search stamps like the rest when no box has the CLIP files.
	assert.equal(shouldStampEditorVision({ machine: box, job: job("source_search_vision", past, {}, now), machines: [box, visionOldImage()], now }), true, "an older replica does not answer a search");
	assert.equal(shouldStampEditorVision({ machine: box, job: job("media_understand", past, { clipTimeline: true }, now), machines: fleet, now }), true, "a scene timeline too");
	assert.equal(shouldStampEditorVision({ machine: box, job: job("source_transcribe", past, {}, now), machines: fleet, now }), false);
	// The compare stays with a live box that has a face recognition model.
	assert.equal(shouldStampEditorVision({ machine: box, job: job("editor_compare_media", past, {}, now), machines: fleet, now }), false);
	// A 4B editor stamps too.
	assert.equal(shouldStampEditorVision({ machine: editor4b(), job: job("media_understand", past, {}, now), machines: [editor4b()], now }), true);
});

test("a live vision replica has the job first; past the spill window it spills, idle-looking replica or not", () => {
	// Under the 2-minute tab fallback, so the editor box reaches a timeline first.
	assert.ok(EDITOR_VISION_SPILL_MS < 2 * 60_000);
	const now = Date.now();
	const box = editor();
	const eyes = vision();
	const machines = [box, eyes];
	const busy = new Set([eyes.instanceId]);
	for (const tool of ["media_understand", "source_index_vision", "source_index_segments", "source_search_vision", "queue_qc_render", "source_index_moments"]) {
		assert.equal(shouldStampEditorVision({ machine: box, job: job(tool, past, {}, now), machines, now }), false, `${tool}: an idle replica is live`);
		assert.equal(shouldStampEditorVision({ machine: box, job: job(tool, past, {}, now), machines, now, busy }), false, `${tool}: busy but under the spill window`);
		assert.equal(shouldStampEditorVision({ machine: box, job: job(tool, EDITOR_VISION_SPILL_MS, {}, now), machines, now, busy }), true, `${tool}: busy past the spill window`);
		assert.equal(shouldStampEditorVision({ machine: box, job: job(tool, EDITOR_VISION_SPILL_MS, {}, now), machines, now }), true, `${tool}: idle-looking past the spill window`);
		assert.equal(shouldStampEditorVision({ machine: box, job: job(tool, past, {}, now), machines: [box, { ...eyes, enabled: false }], now }), true, `${tool}: cordoned replica`);
		assert.equal(shouldStampEditorVision({ machine: box, job: job(tool, past, {}, now), machines: [box, { ...eyes, lastSeenAt: now - 120_000 }], now }), true, `${tool}: gone replica`);
	}
	// Two replicas, one idle-looking: it had the spill window to claim it
	// (salad-vision-8b79d15e never claimed, 2026-11-09), so the job spills.
	const second = { ...eyes, instanceId: "salad-vision-2" };
	assert.equal(shouldStampEditorVision({ machine: box, job: job("media_understand", EDITOR_VISION_SPILL_MS - 1_000, {}, now), machines: [box, eyes, second], now, busy }), false);
	assert.equal(shouldStampEditorVision({ machine: box, job: job("media_understand", EDITOR_VISION_SPILL_MS, {}, now), machines: [box, eyes, second], now, busy }), true);
	assert.equal(shouldStampEditorVision({ machine: box, job: job("media_understand", EDITOR_VISION_SPILL_MS, {}, now), machines: [box, eyes, second], now, busy: new Set([eyes.instanceId, second.instanceId]) }), true);
	// A replica without the CLIP files does not hold sentence work back: it
	// stamps at the grace, as with no replica at all.
	const olderFleet = [box, visionOldImage()];
	assert.equal(shouldStampEditorVision({ machine: box, job: job("source_search_vision", past, { model: "clip_vit_b32" }, now), machines: olderFleet, now }), true);
	assert.equal(shouldStampEditorVision({ machine: box, job: job("source_index_segments", past, { __reindexModel: "clip_vit_b32" }, now), machines: olderFleet, now }), true);
	assert.equal(shouldStampEditorVision({ machine: box, job: job("source_index_vision", past, {}, now), machines: olderFleet, now }), false, "the rest of the index stays with it");
});

test("a stamp held by a box that went away, or that stopped seeing, moves to a live editor", () => {
	const now = Date.now();
	const box = editor();
	const other = { ...editor(), instanceId: "clore-editor-2" };
	for (const key of ["__editorVision", "__chromeIndex", "__chromeUnderstand"]) {
		const j = job("source_index_vision", past, { [key]: other.instanceId }, now);
		assert.equal(shouldStampEditorVision({ machine: box, job: j, machines: [box, other], now }), false, key);
		assert.equal(shouldStampEditorVision({ machine: box, job: j, machines: [box, { ...other, lastSeenAt: now - 120_000 }], now }), true, `${key} gone`);
		assert.equal(shouldStampEditorVision({ machine: box, job: j, machines: [box, { ...other, gpuMode: "llm" }], now }), true, `${key} busy with the LLM`);
		assert.equal(shouldStampEditorVision({ machine: box, job: j, machines: [box], now }), true, `${key} unknown`);
	}
});

test("a stamped job seats the user in the editor's Chrome, not on a 3090; an unstamped one stays with the replica", () => {
	const now = Date.now();
	const box = editor();
	const gpu = comfy();
	const eyes = vision();
	for (const tool of EDITOR_VISION_TOOLS) {
		const stamped = job(tool, past, { __sidecarJob: true, __editorVision: box.instanceId }, now);
		assert.equal(jobClassFor(stamped.tool, stamped.args, [box]), "chrome_interactive", tool);
		const shared = { machines: [box, gpu], occupancy: [], interactiveJobs: [stamped], backgroundJobs: [], now, quantumJobs: 1, quantumSec: 0 };
		const onEditor = assignForInstance({ ...shared, instanceId: box.instanceId, machine: box });
		assert.ok(onEditor.users.some((u) => u.userId === "owner"), `${tool}: seated on the editor`);
		assert.equal(onEditor.comfyJobs.length, 0);
		const onGpu = assignForInstance({ ...shared, instanceId: gpu.instanceId, machine: gpu });
		assert.equal(onGpu.users.length, 0, `${tool}: not on the 3090`);
		// The compare is the one job a 3090 with a face recognition model may still
		// take as a sidecar (the third option); the claim is atomic.
		assert.equal(onGpu.comfyJobs.length, tool === "editor_compare_media" ? 1 : 0, tool);
	}
	for (const tool of ["source_index_vision", "media_understand", "source_index_segments"]) {
		const plain = job(tool, 5_000, { __sidecarJob: true }, now);
		const shared = { machines: [box, eyes], occupancy: [], interactiveJobs: [plain], backgroundJobs: [], now, quantumJobs: 1, quantumSec: 0 };
		const onEditor = assignForInstance({ ...shared, instanceId: box.instanceId, machine: box });
		assert.equal(onEditor.users.length, 0, `${tool}: not on the editor`);
		const onVision = assignForInstance({ ...shared, instanceId: eyes.instanceId, machine: eyes });
		assert.ok(onVision.comfyJobs.some((j) => j.tool === tool), `${tool}: on the replica`);
	}
	// A sentence search goes to a replica with the CLIP files, and never to
	// one on an image from before them.
	const clip = job("source_search_vision", 5_000, { __sidecarJob: true, model: "clip_vit_b32" }, now);
	const seat = (m: MachineView) =>
		assignForInstance({ machines: [box, m], occupancy: [], interactiveJobs: [clip], backgroundJobs: [], now, quantumJobs: 1, quantumSec: 0, instanceId: m.instanceId, machine: m });
	assert.equal(seat(eyes).comfyJobs.length, 1);
	assert.equal(seat(visionOldImage()).comfyJobs.length, 0);
});

test("the editor image scans for every tool; only the stamped box's page claims one; the pending route stamps with the busy set", () => {
	const scans = pendingScansForMachine({ imageTag: "browser-editor-sha-d0fdd00", imageFamily: "browser-editor", llmTier: "qwen9b", features: {} });
	const tools = scans.flatMap((scan) => (scan.kind === "tools" ? scan.tools : []));
	for (const tool of EDITOR_VISION_TOOLS) assert.ok(tools.includes(tool), tool);
	const gemmaScans = pendingScansForMachine({ imageTag: "browser-editor-sha-d0fdd00", imageFamily: "browser-editor", llmTier: "gemma270m", features: {} });
	assert.ok(!gemmaScans.some((s) => s.kind === "tools" && s.tools.includes("media_understand")));
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /const editorVisionHere =/);
	assert.match(client, /if \(editorVisionTool && isSaladWorker\(\) && !editorVisionHere\) return false;/, "a box page takes no vision job but the one stamped for it");
	assert.match(client, /__sidecarJob === true && !editorVisionHere/);
	assert.match(client, /__workerInstanceId/);
	for (const tool of EDITOR_VISION_TOOLS) assert.match(client, new RegExp(`EDITOR_VISION_TOOLS = new Set\\(\\[[\\s\\S]*?"${tool}"`), `${tool} in the page's list`);
	assert.match(client, /\["__editorVision", "__chromeIndex", "__chromeUnderstand"\]/, "the page reads the older stamps too");
	assert.doesNotMatch(client, /chromeIndexHere|chromeUnderstandHere/);
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /shouldStampEditorVision\(\{ machine, job, machines, now, busy \}\)/);
	assert.match(pending, /\[EDITOR_VISION_STAMP\]: machine\.instanceId/);
	assert.match(pending, /\.in\("tool", \[\.\.\.EDITOR_VISION_TOOLS\]\)/, "the busy set is the running vision jobs");
	assert.doesNotMatch(pending, /shouldStampChrome|__chromeIndex|__chromeUnderstand/);
	const scheduler = read("lib/fleet/scheduler.ts");
	assert.match(scheduler, /editorVisionStampedFor\(machine, j\)/);
	assert.doesNotMatch(scheduler, /chromeIndexStampedFor|chromeUnderstandStampedFor/);
	assert.match(scheduler, /if \(isSegmentTool\(tool\) && !segmentBoxSees\(machine\)\) return false;/, "a box without the CLIP files never takes sentence work");
	const features = read("lib/fleet/features.ts");
	assert.match(features, /typeof args\.__editorVision === "string"/);
	const understand = read("packages/actioneditor-editor/services/browser-understand.ts");
	assert.match(understand, /if \(isWorkerPage\(\)\) return null;/, "the box's 9B sits in VRAM past the RAM budget; its manager plans the room");
	assert.match(understand, /if \(!isWorkerPage\(\)\) void promptCloudForDevice\(UNDERSTAND_REFUSED_DETAIL\);/);
	assert.doesNotMatch(understand, /\n\t\tvoid promptCloudForDevice\(/, "no sign-up or upgrade prompt opens in a headless page");
	// The segment handlers the page runs are registered by default.
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /source_index_segments: sourceIndexSegments,/);
	assert.match(handlers, /source_search_vision: sourceSearchVision,/);
});

test("layout QC runs in the editor's Chrome when no Qwen3-VL box is up, and a 27B row changes nothing", () => {
	const now = Date.now();
	const qc = job("queue_qc_render", 50_000, {}, now);
	const old27b = { ...comfy(), instanceId: "clore-old-27b", features: { llm_qwen38: "pass" as const } };
	assert.equal(boxAnswersVisionJob(qc, [editor(), old27b], now), false);
	assert.equal(shouldStampEditorVision({ machine: editor(), job: qc, machines: [editor(), old27b], now }), true);
	// The Chrome stamp is the gate: the check asks for no machine feature of its own.
	assert.equal(requiredMachineFeature("queue_qc_render", [old27b], {}), null);
});

test("the old modules are gone and the unit chain runs this file", () => {
	assert.throws(() => read("lib/fleet/chrome-index.ts"));
	assert.throws(() => read("lib/fleet/chrome-understand.ts"));
	assert.match(read("package.json"), /tsx --test test\/editor-vision-fallback\.test\.ts/);
});

test("which boxes embed a query themselves: live ones with the CLIP files, idle when not running a vision job", () => {
	const now = Date.now();
	const eyes = vision();
	const second = { ...vision(), instanceId: "salad-vision-2" };
	assert.deepEqual(boxRunnerView([editor(), comfy(), visionOldImage()], new Set(), now), { live: 0, idle: 0 }, "no CLIP files, no count");
	assert.deepEqual(boxRunnerView([editor(), eyes, second], new Set(), now), { live: 2, idle: 2 });
	// 2026-11-08: both replicas were hours into an index (c6926494 sat pending).
	assert.deepEqual(
		boxRunnerView([editor(), eyes, second], new Map([[eyes.instanceId, now - 3_600_000], [second.instanceId, now - 7_200_000]]), now),
		{ live: 2, idle: 0 },
	);
	assert.deepEqual(boxRunnerView([{ ...eyes, lastSeenAt: now - 120_000 }], new Set(), now), { live: 0, idle: 0 }, "gone");
});
