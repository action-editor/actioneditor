import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	isComfyTool,
	jobClassFor,
	requiredMachineFeature,
} from "../lib/fleet/features";
import {
	assertComposePrompt,
	COMPOSE_BODY_LOCK,
	COMPOSE_EDIT_LOCK,
	COMPOSE_LIGHTING_LOCK,
	COMPOSE_SIZE_PRESETS,
	composePresetId,
	composePromptWithRefs,
	composeUrlFromResult,
	parseComposeImageUrls,
	imageSizeFromBytes,
	frameExtendPlan,
	frameForKeepScene,
	COMPOSE_MAX_PIXELS,
	extendCanvasSize,
	snapComposeSize,
	composeKeepsScene,
	keepSceneComposeFields,
	classifyComposePoseRisk,
	shouldDeferComposeForPose,
	shouldSkipComposeBodyLock,
} from "../lib/image/compose";
import {
	deviceCanHandle,
	toolDemand,
} from "../lib/mcp/device-capability-routing";
import { generatedPersistSpec } from "../lib/mcp/persist-generated";
import { editorTools } from "../lib/mcp/tools/editor";
import { enrichToolResult } from "../lib/mcp/workflow";
import {
	applyWorkflowInputs,
	COMPOSE_BODY_LOCK as WORKER_BODY_LOCK,
	COMPOSE_LIGHTING_LOCK as WORKER_LIGHTING_LOCK,
	KLEIN_MAX_STEPS,
	kleinSizeFor,
	withKleinRefTags,
} from "../workers/ai-image-video/src/comfy-runtime.mjs";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("snapComposeSize aligns to 16 and caps pixels", () => {
	assert.deepEqual(snapComposeSize(770, 1030), { width: 768, height: 1024 });
	assert.deepEqual(snapComposeSize(200, 200), { width: 256, height: 256 });
	const big = snapComposeSize(4000, 4000);
	assert.ok(big.width <= 1536 && big.height <= 1536);
	assert.ok(big.width * big.height <= 1328 * 1328);
	assert.equal(big.width % 16, 0);
	assert.equal(big.height % 16, 0);
});

test("presets cover common ratios including custom leftover", () => {
	assert.ok(COMPOSE_SIZE_PRESETS.some((p) => p.id === "9:16"));
	assert.ok(COMPOSE_SIZE_PRESETS.some((p) => p.id === "16:9"));
	assert.equal(composePresetId(768, 1152), "2:3");
	assert.equal(composePresetId(1152, 768), "3:2");
	assert.equal(frameExtendPlan(768, 1152, 768, 1344), "sides");
	assert.equal(frameExtendPlan(512, 768, 768, 768), "sides");
	assert.equal(frameExtendPlan(768, 1344, 1344, 768), "sides");
	assert.equal(frameExtendPlan(768, 1344, 768, 1152), "sides");
	const sidePad = extendCanvasSize(768, 1344, 768, 1152);
	assert.equal(sidePad.plan, "sides");
	assert.equal(sidePad.height, 1344);
	assert.ok(sidePad.width > 768);
	assert.equal(frameExtendPlan(768, 1344, 768, 1344), "same");
	assert.deepEqual(extendCanvasSize(512, 768, 768, 1344), {
		plan: "sides",
		width: 512,
		height: 896,
	});
	assert.equal(frameExtendPlan(1024, 1024, 1024, 1088), "ends");
	assert.equal(frameExtendPlan(1024, 1024, 1024, 1152), "sides");
	assert.equal(
		frameForKeepScene("standing on the same street", { width: 1024, height: 1024 }, { plan: "ends", width: 1024, height: 1088 })?.plan,
		"ends",
	);
	assert.equal(
		frameForKeepScene("standing on the same street", { width: 1024, height: 1024 }, { plan: "sides", width: 1024, height: 1152 })?.plan,
		"sides",
	);
	assert.equal(
		frameForKeepScene("standing on a beach", { width: 1024, height: 1024 }, { plan: "ends", width: 1024, height: 1088 })?.plan,
		"sides",
	);
	// What she looks at, a prop or a spot in the frame is not a place (job e6d9392e replaced the room with "a camera").
	for (const prompt of [
		"She smiles at the camera.",
		"She is looking at the door.",
		"She holds a cup in the air.",
		"She leans on the left.",
		"She waves in the same living room.",
		// Only a word that names somewhere to be is a place: each of these used to replace the room.
		"She is in a red dress.",
		"She puts the cup on the table.",
		"The donuts are on a tray.",
		"She is in a good mood.",
		"She is laughing at a joke.",
		"A cat is on the couch beside her.",
		"The lamp in the corner is switched on.",
		"She has sparkles on her dress and a mushroom on a spoon.",
	]) {
		assert.equal(
			frameForKeepScene(prompt, { width: 448, height: 768 }, { plan: "ends", width: 448, height: 800 })?.plan,
			"ends",
			prompt,
		);
	}
	assert.equal(
		frameForKeepScene("She smiles at the cafe.", { width: 448, height: 768 }, { plan: "ends", width: 448, height: 800 })?.plan,
		"sides",
	);
	for (const prompt of ["She is in a coffee shop.", "She is on a boat.", "She is in the kitchen holding a cup.", "She is at a wedding."]) {
		assert.equal(
			frameForKeepScene(prompt, { width: 448, height: 768 }, { plan: "ends", width: 448, height: 800 })?.plan,
			"sides",
			prompt,
		);
	}
	const wide = extendCanvasSize(768, 1344, 1344, 768);
	assert.equal(wide.plan, "sides");
	assert.ok(wide.width > wide.height);
	assert.ok(wide.width * wide.height <= COMPOSE_MAX_PIXELS);
	assert.equal(composePresetId(800, 900), "custom");
	const phone = extendCanvasSize(3024, 4032, 1920, 1080);
	assert.equal(phone.plan, "sides");
	assert.ok(phone.width * phone.height <= COMPOSE_MAX_PIXELS);
	assert.ok(phone.width > phone.height);
});

test("parseComposeImageUrls keeps unique http(s) and caps at 6", () => {
	assert.deepEqual(
		parseComposeImageUrls([
			"https://cdn.example/a.png",
			"  https://cdn.example/a.png  ",
			"ftp://nope",
			"https://cdn.example/b.jpg",
			"https://cdn.example/c.webp",
			"https://cdn.example/d.png",
			"https://cdn.example/e.png",
			"https://cdn.example/f.png",
			"https://cdn.example/g.png",
		]),
		[
			"https://cdn.example/a.png",
			"https://cdn.example/b.jpg",
			"https://cdn.example/c.webp",
			"https://cdn.example/d.png",
			"https://cdn.example/e.png",
			"https://cdn.example/f.png",
		],
	);
	assert.deepEqual(parseComposeImageUrls("https://cdn.example/a.png"), []);
});

test("compose prompt prefixes Picture refs unless already present", () => {
	assert.equal(COMPOSE_BODY_LOCK, WORKER_BODY_LOCK);
	assert.equal(COMPOSE_LIGHTING_LOCK, WORKER_LIGHTING_LOCK);
	assert.equal(
		composePromptWithRefs("hold the bottle", 2),
		`Use Picture 1, Picture 2 as visual references. hold the bottle ${COMPOSE_BODY_LOCK} ${COMPOSE_LIGHTING_LOCK}`,
	);
	assert.equal(
		composePromptWithRefs("The man from Picture 1 holding Picture 2", 2),
		`The man from Picture 1 holding Picture 2 ${COMPOSE_BODY_LOCK} ${COMPOSE_LIGHTING_LOCK}`,
	);
	assert.equal(
		composePromptWithRefs(`hold the bottle ${COMPOSE_BODY_LOCK}`, 2),
		`Use Picture 1, Picture 2 as visual references. hold the bottle ${COMPOSE_BODY_LOCK} ${COMPOSE_LIGHTING_LOCK}`,
	);
	assert.throws(() => assertComposePrompt(""), /prompt/);
	assert.throws(
		() => assertComposePrompt("a child in a warehouse"),
		/Child-related/,
	);
});

test("skipBodyLock drops the silhouette lock so a pose can change", () => {
	assert.equal(
		composePromptWithRefs("The person from Picture 1 now standing", 1, {
			skipBodyLock: true,
		}),
		`The person from Picture 1 now standing ${COMPOSE_LIGHTING_LOCK}`,
	);
	assert.equal(
		composePromptWithRefs(
			`The person from Picture 1 now standing ${COMPOSE_BODY_LOCK}`,
			1,
			{ skipBodyLock: true },
		),
		`The person from Picture 1 now standing ${COMPOSE_LIGHTING_LOCK}`,
	);
	assert.match(
		composePromptWithRefs("now standing", 1, { skipBodyLock: true }),
		new RegExp(
			`^Use Picture 1 as visual references\\. now standing ${COMPOSE_LIGHTING_LOCK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
		),
	);
});

test("From images keeps the photo instead of replacing the setting", () => {
	const prompt = composePromptWithRefs("change her jacket and the bag beside her", 1, {
		keepScene: true,
	});
	assert.match(prompt, /do not replace the room/i);
	assert.match(prompt, /same belly, hips, chest, and width/);
	const street = composePromptWithRefs(
		"She is wearing a white t-shirt on a street.",
		1,
		{ keepScene: true },
	);
	assert.doesNotMatch(street, /do not replace the room/);
	assert.match(street, /same belly, hips, chest, and width/);
	assert.match(street, /white t-shirt/);
	assert.doesNotMatch(prompt, /Replace the setting/);
	assert.match(prompt, new RegExp(COMPOSE_EDIT_LOCK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.equal(prompt.split("Picture 1 is the photo to edit").length - 1, 1);
	assert.doesNotMatch(prompt, /another person/i);
	const twice = composePromptWithRefs(prompt, 1, { keepScene: true });
	assert.equal(twice.split("Picture 1 is the photo to edit").length - 1, 1);
	assert.equal(
		twice.split("Keep the same belly, hips, chest, and width as Picture 1").length - 1,
		1,
	);
	const panel = read("packages/actioneditor-editor/editor/GenerateImagePanel.tsx");
	assert.match(panel, /keepScene: true/);
	assert.match(panel, /targetWidth: composeSize.width/);
	assert.match(read("lib/ai-content/compose.ts"), /keepScene \? null/);
	assert.match(read("lib/mcp/relay.ts"), /keepScene/);
});

test("sitting or lying drops the silhouette lock without an explicit flag", () => {
	assert.equal(shouldSkipComposeBodyLock("lie on her back in bed"), true);
	assert.equal(shouldSkipComposeBodyLock("sitting on a sofa eating"), true);
	assert.equal(shouldSkipComposeBodyLock("she stands up from the bed"), true);
	assert.equal(
		shouldSkipComposeBodyLock("purple t-shirt and black leggings, same pose"),
		false,
	);
	assert.equal(
		classifyComposePoseRisk("lying on her back in bed eating a donut").posture,
		"recumbent",
	);
	assert.equal(
		classifyComposePoseRisk("sitting upright on a park bench").posture,
		"seated",
	);
	assert.equal(classifyComposePoseRisk("full body so shoes are visible").reframe, true);
	assert.equal(
		classifyComposePoseRisk("keep the pose, purple shirt, gym").risky,
		false,
	);
	assert.equal(
		classifyComposePoseRisk("keep the pose, still lying in bed, purple shirt")
			.poseChange,
		false,
	);
	assert.equal(
		shouldSkipComposeBodyLock(
			"keep the pose, still lying in bed, purple shirt",
		),
		false,
	);
	assert.equal(
		classifyComposePoseRisk("Do not pull the camera back. Keep the pose.")
			.reframe,
		false,
	);
	assert.equal(
		classifyComposePoseRisk("standing on a park bench, same pose").posture,
		"upright",
	);
	assert.equal(
		classifyComposePoseRisk("a sitting room with a purple sofa").risky,
		false,
	);
	assert.equal(
		shouldSkipComposeBodyLock("full body so shoes are visible"),
		false,
	);
	assert.equal(
		classifyComposePoseRisk("full body so shoes are visible").risky,
		true,
	);
	assert.doesNotMatch(
		composePromptWithRefs("sitting on a sofa facing the camera", 1),
		/exact silhouette/,
	);
	assert.match(
		composePromptWithRefs("keep the pose, purple t-shirt on the sidewalk", 1),
		/exact silhouette/,
	);
	assert.match(
		composePromptWithRefs("full body so shoes are visible", 1),
		/exact silhouette/,
	);
	assert.equal(
		classifyComposePoseRisk("lying on her back in bed eating a donut")
			.transition,
		"stand_to_lie",
	);
	assert.equal(
		shouldDeferComposeForPose("lying on her back in bed eating a donut"),
		true,
	);
	assert.equal(
		classifyComposePoseRisk("in bed eating a donut").transition,
		"stand_to_lie",
	);
	assert.equal(
		classifyComposePoseRisk("sitting on the bed").transition,
		"stand_to_sit",
	);
	assert.equal(
		shouldDeferComposeForPose(
			"keep the pose, still lying in bed, purple shirt",
		),
		false,
	);
	assert.equal(
		shouldDeferComposeForPose("full body so shoes are visible"),
		false,
	);
});

test("compose pose risk nextStep offers posing the mesh", () => {
	const safe = enrichToolResult("editor_compose_image", {
		url: "https://cdn/a.png",
	}) as {
		nextStep?: { askUser?: string; alternatives?: { tool: string }[] };
	};
	assert.equal(
		(safe.nextStep?.alternatives ?? []).some(
			(a) => a.tool === "avatar_generate_mesh",
		),
		false,
	);
	assert.doesNotMatch(String(safe.nextStep?.askUser ?? ""), /Pose\/camera change/);

	const risky = enrichToolResult("editor_compose_image", {
		url: "https://cdn/a.png",
		composePoseRisk: {
			risky: true,
			poseChange: true,
			transition: "stand_to_sit",
			reasons: ["prompt asks them to sit"],
		},
	}) as {
		nextStep?: { askUser?: string; alternatives?: { tool: string }[] };
	};
	assert.match(String(risky.nextStep?.askUser ?? ""), /Pose\/camera change/);
	assert.equal(
		(risky.nextStep?.alternatives ?? []).some(
			(a) => a.tool === "avatar_generate_mesh",
		),
		true,
	);

	const deferred = enrichToolResult("editor_compose_image", {
		ok: false,
		skipped: "pose-change",
		error: "A standing still cannot be laid down by image edit",
		composePoseRisk: {
			risky: true,
			poseChange: true,
			transition: "stand_to_lie",
			reasons: ["prompt asks them to lie down or recline"],
		},
	}) as {
		nextStep?: {
			tool?: string;
			args?: { action?: string };
			askUser?: string;
			alternatives?: { tool: string }[];
		};
	};
	assert.equal(deferred.nextStep?.tool, "editor_add_object3d");
	assert.equal(deferred.nextStep?.args?.action, "lie");
	assert.match(String(deferred.nextStep?.askUser ?? ""), /lying/);
	assert.equal(
		(deferred.nextStep?.alternatives ?? []).some(
			(a) => a.tool === "editor_compose_image",
		),
		true,
	);
});

test("composeUrlFromResult reads url or first keeper", () => {
	assert.equal(
		composeUrlFromResult({ url: "https://cdn/a.png" }),
		"https://cdn/a.png",
	);
	assert.equal(
		composeUrlFromResult({ kept: [{ url: "https://cdn/b.png" }] }),
		"https://cdn/b.png",
	);
	assert.equal(composeUrlFromResult({ ok: true }), null);
});

test("editor_compose_image is a worker Comfy job", () => {
	const tool = editorTools.find((t) => t.name === "editor_compose_image");
	assert.ok(tool);
	assert.equal(tool?.runtime, "browser");
	assert.equal((tool as { longRunning?: boolean }).longRunning, true);
	assert.match(String(tool?.description), /this MCP account's My Files/);
	assert.match(String(tool?.description), /composePoseRisk/);
	assert.match(String(tool?.description), /backgroundImage/);
	const schema = tool?.inputSchema as { properties?: Record<string, { maxItems?: number }> };
	assert.equal(schema?.properties?.images?.maxItems, 6);
	assert.equal(typeof schema?.properties?.backgroundImage, "object");
	assert.match(String(tool?.description), /action lie/);
	assert.equal(
		generatedPersistSpec("editor_compose_image")?.mediaType,
		"image",
	);
	assert.equal(isComfyTool("editor_compose_image"), true);
	assert.equal(
		requiredMachineFeature("editor_compose_image", []),
		"comfy_image_edit",
	);
	assert.equal(
		jobClassFor("editor_compose_image", {}, []),
		"comfy_interactive",
	);
	assert.equal(toolDemand("editor_compose_image"), "gpu");
	assert.equal(
		deviceCanHandle("gpu", { webgpu: true }, "editor_compose_image"),
		false,
	);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /editor_compose_image/);
	assert.match(relay, /shouldStampComfyJob/);
	assert.match(relay, /shouldDeferComposeForPose/);
	assert.match(relay, /forceCompose/);
	assert.match(relay, /backgroundImage/);
	assert.match(relay, /reframePlate/);
	assert.match(read("lib/mcp/fallback-policy.ts"), /editor_compose_image/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /editor_compose_image/);
	assert.match(
		read("lib/mcp/retryable.ts"),
		/runs on the GPU worker, not in this tab/,
	);
});

const KLEIN = "workers/ai-image-video/comfy/workflows/flux2_klein_edit.json";

test("locked flux2_klein_edit maps prompt, size, and up to three refs", () => {
	const graph = JSON.parse(read(KLEIN));
	applyWorkflowInputs("flux2_klein_edit", graph, {
		prompt: "the man from Picture 1 holding the bottle from Picture 2",
		width: 832,
		height: 1216,
		image1: "steve.png",
		image2: "product.png",
		image3: "extra.png",
		seed: 99,
	});
	assert.equal(
		graph["4"].inputs.text,
		withKleinRefTags(
			`the man from Picture 1 holding the bottle from Picture 2 ${COMPOSE_BODY_LOCK} ${COMPOSE_LIGHTING_LOCK}`,
		),
	);
	assert.match(graph["4"].inputs.text, /^the man from Image 1 holding the bottle from Image 2 Image 1 is the person lock/);
	assert.doesNotMatch(graph["4"].inputs.text, /Picture \d/);
	assert.equal(graph["13"].class_type, "EmptyFlux2LatentImage");
	assert.equal(graph["13"].inputs.width, 832);
	assert.equal(graph["13"].inputs.height, 1216);
	// The scheduler's shift reads the same size as the latent.
	assert.equal(graph["14"].inputs.width, 832);
	assert.equal(graph["14"].inputs.height, 1216);
	assert.equal(graph["7"].inputs.image, "steve.png");
	assert.equal(graph["20"].inputs.image, "product.png");
	assert.equal(graph["25"].inputs.image, "extra.png");
	// Each ref chains onto the last on both sides of the guider.
	assert.deepEqual(graph["23"].inputs.conditioning, ["10", 0]);
	assert.deepEqual(graph["24"].inputs.conditioning, ["11", 0]);
	assert.deepEqual(graph["28"].inputs.conditioning, ["23", 0]);
	assert.deepEqual(graph["12"].inputs.positive, ["28", 0]);
	assert.deepEqual(graph["12"].inputs.negative, ["29", 0]);
	assert.equal(graph["15"].inputs.noise_seed, 99);
	assert.equal(graph["14"].inputs.steps, 4);
	assert.equal(graph["12"].inputs.cfg, 1);
	assert.deepEqual(graph["17"].inputs.latent_image, ["13", 0]);
	assert.doesNotMatch(read(KLEIN), /weight gain|slimming/);
	assert.match(
		read("packages/actioneditor-editor/editor/GenerateImagePanel.tsx"),
		/\/api\/ai-content\/compose/,
	);
	assert.match(
		read("lib/ai-content/compose.ts"),
		/recordGeneratePrompt/,
		"From images must save the typed prompt, not only the worker job",
	);
	assert.match(
		read("app/api/ai-content/compose/route.ts"),
		/getServiceSupabase/,
	);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /composeBundleId\(\)/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /STILL_TIMEOUT_MS/);
	assert.match(
		read("workers/ai-image-video/src/comfy-jobs.mjs"),
		/export const STILL_TIMEOUT_MS = 20 \* 60_000/,
	);
	assert.match(
		read("workers/ai-image-video/src/comfy-bundle-status.mjs"),
		/COMPOSE_BUNDLE = "flux2-klein"/,
	);
	const inventory = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(inventory, /flux-2-klein-4b-fp8\.safetensors/);
	assert.match(inventory, /qwen_3_4b\.safetensors/);
	assert.match(inventory, /flux2-vae\.safetensors/);
	assert.match(inventory, /"flux2-klein": "comfy_image_edit"/);
	assert.doesNotMatch(inventory, /qwen_image_2\.1_int8/);
	// 2511 is back as a caller's choice beside klein (2026-12-07), in its own bundle.
	assert.match(inventory, /"qwen-image-edit": "comfy_image_edit_2511"/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /composeWorkflowName/);
});

test("klein ignores Qwen sampler overrides it cannot run", () => {
	const graph = JSON.parse(read(KLEIN));
	applyWorkflowInputs("flux2_klein_edit", graph, {
		image1: "character.png",
		prompt: "She is walking beside a pool smiling.",
		skipLightning: true,
		steps: 28,
		cfg: 4,
		denoise: 0.86,
		skipComposeBodyLock: true,
	});
	// Distilled: CFG stays 1 and steps cap, so an old 28/CFG4 recipe cannot burn it.
	assert.equal(graph["12"].inputs.cfg, 1);
	assert.equal(graph["14"].inputs.steps, KLEIN_MAX_STEPS);
	assert.ok(graph["4"].inputs.text.startsWith("She is walking beside a pool smiling."));
	assert.ok(graph["4"].inputs.text.includes(withKleinRefTags(COMPOSE_LIGHTING_LOCK)));
	assert.doesNotMatch(graph["4"].inputs.text, /person lock/);
	assert.match(read("lib/mcp/relay.ts"), /skipLightning/);
	assert.doesNotMatch(read("lib/mcp/relay.ts"), /denoise: opts\.args\?\.denoise/);
});

test("klein draws at Picture 1's aspect near one megapixel when no size is asked", () => {
	assert.deepEqual(kleinSizeFor(3024, 4032), { width: 880, height: 1184 });
	assert.deepEqual(kleinSizeFor(1920, 1080), { width: 1360, height: 768 });
	assert.equal(kleinSizeFor(0, 100), null);
	const graph = JSON.parse(read(KLEIN));
	applyWorkflowInputs("flux2_klein_edit", graph, {
		image1: "wide.png",
		prompt: "x",
		kleinSize: { width: 1360, height: 768 },
	});
	assert.equal(graph["13"].inputs.width, 1360);
	assert.equal(graph["14"].inputs.height, 768);
});

test("an outpaint samples the plate and noises only the new margin", () => {
	const graph = JSON.parse(read(KLEIN));
	applyWorkflowInputs("flux2_klein_edit", graph, {
		prompt: "Continue this photo outward.",
		image1: "plate.png",
		outpaintMask: "plate-mask.png",
		skipComposeBodyLock: true,
		skipLightingLock: true,
	});
	assert.equal(graph["30"].inputs.image, "plate-mask.png");
	assert.equal(graph["31"].class_type, "ImageToMask");
	assert.equal(graph["32"].class_type, "VAEEncodeForInpaint");
	assert.equal(graph["32"].inputs.grow_mask_by, 8);
	assert.deepEqual(graph["32"].inputs.pixels, ["7", 0]);
	assert.deepEqual(graph["17"].inputs.latent_image, ["32", 0]);
});

/**
 * One top-level function's source, ending at the next top-level declaration.
 * Slicing to a marker further down the file silently absorbs anything inserted
 * in between, which is how an unrelated function's inputs ended up being read
 * as the anchor's.
 */
function topLevelFn(source: string, name: string): string {
	const start = source.indexOf(`export async function ${name}`);
	assert.ok(start >= 0, `${name} should still exist in the source`);
	const rest = source.slice(start + 1);
	const next = ["\n/**", "\nexport ", "\nfunction ", "\nasync function "]
		.map((marker) => rest.indexOf(marker))
		.filter((at) => at >= 0);
	return next.length ? rest.slice(0, Math.min(...next)) : rest;
}

test("a klein edit of one person carries the body lock and the lighting lock", () => {
	const graph = JSON.parse(read(KLEIN));
	applyWorkflowInputs("flux2_klein_edit", graph, {
		image1: "character.png",
		prompt: "The same person, standing on the right side of the frame",
	});
	assert.ok(graph["4"].inputs.text.endsWith(withKleinRefTags(COMPOSE_LIGHTING_LOCK)));
	assert.ok(graph["4"].inputs.text.includes(withKleinRefTags(COMPOSE_BODY_LOCK)));
});

test("PNG IHDR size is read without a default canvas", () => {
	const bytes = new Uint8Array(24);
	bytes[0] = 0x89;
	bytes[1] = 0x50;
	bytes[2] = 0x4e;
	bytes[3] = 0x47;
	bytes[16] = 0;
	bytes[17] = 0;
	bytes[18] = 0x03;
	bytes[19] = 0;
	bytes[20] = 0;
	bytes[21] = 0;
	bytes[22] = 0x04;
	bytes[23] = 0;
	assert.deepEqual(imageSizeFromBytes(bytes), { width: 768, height: 1024 });
	assert.equal(imageSizeFromBytes(new Uint8Array([1, 2, 3])), null);
	assert.doesNotMatch(
		read("lib/mcp/relay.ts"),
		/steps: opts\.args\?\.steps \?\? COMPOSE_EDIT_FULL_SAMPLER\.steps/,
	);
	assert.match(readSource("lib/mcp/tools/editor.ts"), /skipLightning/);
});

test("keepScene compose plans a background split and forwards removeBackground only when set", async () => {
	const planned = await keepSceneComposeFields({
		prompt: "Put her in a blue room",
		imageUrl: "",
		targetWidth: 768,
		targetHeight: 1344,
	});
	assert.equal(planned.keepScene, true);
	assert.match(String(planned.prompt), /blue room/);
	assert.match(String(planned.editPrompt), /blue room/);
	assert.match(String(planned.backgroundPrompt), /room/);
	assert.equal(planned.removeBackground, undefined);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /composeKeepsScene\(opts\.args\?\.keepScene, images\.length, Boolean\(backgroundImage\)\)/);
	// One photo keeps its size; two or more are drawn together unless the caller says otherwise.
	assert.equal(composeKeepsScene(undefined, 1, false), true);
	assert.equal(composeKeepsScene(undefined, 2, false), false);
	assert.equal(composeKeepsScene(undefined, 2, true), true);
	assert.equal(composeKeepsScene(true, 3, false), true);
	assert.equal(composeKeepsScene(false, 1, false), false);
	// The pose deferral is for one person from one photo.
	assert.match(relay, /!forceCompose && !keepScene && images\.length < 2/);
	assert.match(relay, /removeBackground === true/);
});
