/**
 * Qwen Image Edit 2511 and Wan 2.2 TI2V 5B as choices on every generation
 * machine: the app routes a call that
 * names one to a machine with that model, the box loads its bundle and graph,
 * the AWS panel waits for its download group, and the desktop runs it as its
 * own Local AI kind. klein and the 14B stay the defaults everywhere.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { editKindFor, KIND_WORKFLOW, wantsWan5bForm } from "../lib/desktop/comfy/job-api";
import { desktopRunsArgs, desktopRunsScene } from "../lib/desktop/comfy/fleet-job";
import { requiredMachineFeature } from "../lib/fleet/features";
import { bundlesForComfyJob, composeWorkflowName } from "../workers/ai-image-video/src/comfy-bundle-status.mjs";
import { applyWorkflowInputs } from "../workers/ai-image-video/src/comfy-runtime.mjs";
import { groupForPath, groupsForJob } from "../workers/gpu-panel/model-download.mjs";
import { mcpInputSchema } from "../workers/gpu-panel/mcp-jobs.mjs";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("app routing: a named model needs that model's machine feature; the default does not", () => {
	const none = [{ status: "ready" as const, enabled: true, features: {} }];
	assert.equal(requiredMachineFeature("editor_compose_image", none, { images: ["https://x/a.png"], editModel: "qwen-edit-2511" }), "comfy_image_edit_2511");
	assert.equal(requiredMachineFeature("editor_compose_image", none, { images: ["https://x/a.png"] }), "comfy_image_edit");
	assert.equal(requiredMachineFeature("editor_animate_image", none, { image: "https://x/a.png", videoModel: "wan-5b" }), "comfy_ti2v_5b");
	assert.notEqual(requiredMachineFeature("editor_animate_image", none, { image: "https://x/a.png" }), "comfy_ti2v_5b");
});

test("box: the bundle and graph follow the choice; klein stays the default", () => {
	assert.equal(composeWorkflowName(), "flux2_klein_edit");
	assert.equal(composeWorkflowName("qwen-edit-2511"), "qwen_image_edit_2511");
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_compose_image", args: { editModel: "qwen-edit-2511" } }), ["qwen-image-edit"]);
	assert.deepEqual(bundlesForComfyJob({ tool: "editor_animate_image", args: { videoModel: "wan-5b" } }), ["wan-ti2v-5b"]);
});

test("box: the 2511 graph takes the prompt, size, seed and up to three pictures", () => {
	const graph = JSON.parse(read("workers/ai-image-video/comfy/workflows/qwen_image_edit_2511.json"));
	applyWorkflowInputs("qwen_image_edit_2511", graph, {
		prompt: "Put <image2> on the table in <image1>.",
		seed: 7,
		width: 1000,
		height: 1500,
		image1: "a.png",
		image2: "b.png",
		image3: "c.png",
		steps: 40,
	});
	assert.equal(graph["30"].inputs.image, "a.png");
	assert.equal(graph["32"].inputs.image, "b.png");
	assert.equal(graph["34"].inputs.image, "c.png");
	assert.deepEqual(graph["8"].inputs.image2, ["33", 0]);
	assert.deepEqual(graph["9"].inputs.image3, ["35", 0]);
	assert.match(graph["8"].inputs.prompt, /Picture 2 on the table in Picture 1/);
	assert.equal(graph["11"].inputs.seed, 7);
	assert.ok(graph["11"].inputs.steps <= 8, "Lightning: a few steps, never the caller's 40");
	assert.equal(graph["10"].inputs.width % 16, 0);
	assert.equal(graph["10"].inputs.height % 16, 0);
});

test("AWS panel: a choice waits for its own group; the default never waits for one", () => {
	assert.equal(groupForPath("diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors"), "edit-2511");
	assert.equal(groupForPath("diffusion_models/wan2.2_ti2v_5B_fp16.safetensors"), "video-5b");
	// The shared files stay where the defaults read them.
	assert.equal(groupForPath("diffusion_models/qwen_image_fp8_e4m3fn.safetensors"), "image");
	assert.equal(groupForPath("text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors"), "image");
	assert.ok(groupsForJob("image_edit", { model: "qwen-edit-2511" }).includes("edit-2511"));
	assert.ok(!groupsForJob("image_edit", {}).includes("edit-2511"));
	assert.ok(groupsForJob("i2v", { model: "wan-5b" }).includes("video-5b"));
	assert.ok(!groupsForJob("i2v", {}).includes("video-5b"));
	assert.deepEqual(mcpInputSchema("image_edit").properties.editModel.enum, ["klein", "qwen-edit-2511"]);
	assert.deepEqual(mcpInputSchema("i2v").properties.videoModel.enum, ["wan-14b", "wan-5b"]);
});

test("desktop: 2511 is its own kind and graph; the 5B is asked for by name; account jobs with a choice stay on the boxes", () => {
	assert.equal(editKindFor("image_edit", { model: "qwen-edit-2511" }), "image_edit_2511");
	assert.equal(editKindFor("image_edit", {}), "image_edit");
	assert.equal(editKindFor("txt2img", { model: "qwen-edit-2511" }), "txt2img");
	assert.equal(KIND_WORKFLOW.image_edit_2511, "qwen_image_edit_2511");
	assert.ok(wantsWan5bForm("wan-5b") && wantsWan5bForm("Wan 5B") && !wantsWan5bForm("wan-14b") && !wantsWan5bForm(undefined));
	const images = ["https://x/a.png"];
	assert.equal(desktopRunsArgs("editor_compose_image", { prompt: "p", images }), true);
	assert.equal(desktopRunsArgs("editor_compose_image", { prompt: "p", images, editModel: "qwen-edit-2511" }), false);
	const opts = { host: true, i2v: true, klein: true };
	assert.equal(desktopRunsScene("editor_animate_image", { image: images[0] }, opts), true);
	assert.equal(desktopRunsScene("editor_animate_image", { image: images[0], videoModel: "wan-5b" }, opts), false);
});
