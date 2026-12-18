import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { nvidiaSmiHasGpu } from "../workers/ai-image-video/src/nvidia-smi.mjs";
import {
	qwen9bBakeModels,
	qwen4bBakeModels,
	chatterboxBakeModels,
	whisperSmallBakeModels,
	requiredHfGroups,
} from "../workers/ai-image-video/src/stack-plan.mjs";
import {
	BROWSER_EDITOR_BAKE_FILES,
	QWEN4B_FILES,
	QWEN4B_WASM,
	QWEN9B_FILES,
	QWEN9B_WASM,
	browserEditorMissingFiles,
	browserEditorReady,
	browserEditorTarget,
	browserEditorTierFiles,
	secretConfigured,
} from "../workers/ai-image-video/src/browser-editor-ready.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function withEnv(name: string, value: string | undefined, fn: () => void) {
	const previous = process.env[name];
	if (value == null) delete process.env[name];
	else process.env[name] = value;
	try {
		fn();
	} finally {
		if (previous == null) delete process.env[name];
		else process.env[name] = previous;
	}
}

test("nvidia-smi with no device is not a driver", () => {
	assert.equal(nvidiaSmiHasGpu(""), false);
	assert.equal(nvidiaSmiHasGpu("NVIDIA GeForce RTX 3060, 12288 MiB"), true);
});

test("the two Qwens are baked only when a tier asks for them", () => {
	withEnv("BAKE_QWEN9B", undefined, () => assert.equal(qwen9bBakeModels().length, 0));
	withEnv("BAKE_QWEN9B", "1", () => {
		assert.equal(qwen9bBakeModels().length, 1);
		assert.equal(qwen9bBakeModels()[0].repo, "mlc-ai/Qwen3.5-9B-q4f16_1-MLC");
	});
	withEnv("BAKE_QWEN4B", undefined, () => {
		assert.equal(qwen4bBakeModels().length, 0);
		assert.ok(
			!requiredHfGroups().some((g) => g.repo === "mlc-ai/Qwen3.5-4B-q4f16_1-MLC"),
			"verify-models does not require the 4B unless the tier bakes it",
		);
	});
	withEnv("BAKE_QWEN4B", "1", () => {
		const models = qwen4bBakeModels();
		assert.equal(models.length, 1);
		assert.equal(models[0].repo, "mlc-ai/Qwen3.5-4B-q4f16_1-MLC");
		assert.equal(models[0].includeLargeBins, true);
		const group = requiredHfGroups().find((g) => g.repo === "mlc-ai/Qwen3.5-4B-q4f16_1-MLC");
		assert.ok(group);
		assert.deepEqual(group?.files, ["tensor-cache.json", "params_shard_0.bin", "params_shard_77.bin"]);
	});
	const fetcher = read("workers/ai-image-video/scripts/fetch-models.mjs");
	assert.match(fetcher, /qwen4bBakeModels/);
	assert.match(fetcher, /\.\.\.QWEN4B_MODELS,/);
	assert.match(read("workers/ai-image-video/scripts/verify-models.mjs"), /bakesQwen4b\(\) && group\.repo === "mlc-ai\/Qwen3\.5-4B-q4f16_1-MLC"/);
});

test("every editor tier bakes whisper-small.en_timestamped", () => {
	withEnv("BAKE_WHISPER_SMALL", undefined, () => assert.equal(whisperSmallBakeModels().length, 0));
	withEnv("BAKE_WHISPER_SMALL", "1", () => {
		const models = whisperSmallBakeModels();
		assert.equal(models.length, 1);
		assert.equal(models[0].repo, "onnx-community/whisper-small.en_timestamped");
		assert.ok(models[0].bigAllow.includes("onnx/encoder_model.onnx"));
		assert.ok(models[0].bigAllow.includes("onnx/decoder_model_merged_q4.onnx"));
	});
	for (const tier of ["qwen9b", "qwen4b", "gemma270m"]) {
		const { files } = browserEditorTierFiles(tier);
		assert.ok(files.some((f) => f.includes("whisper-small.en_timestamped")), tier);
		assert.ok(files.some((f) => f.includes("Qwen3-0.6B")), `${tier} keeps the 0.6B fallback`);
		assert.ok(!files.some((f) => f.includes("whisper-tiny.en")), tier);
	}
});

test("Chatterbox is baked only when a Qwen tier asks for it, and SD-Turbo is in no plan", () => {
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.doesNotMatch(plan, /sd-turbo|BAKE_SD_TURBO|clip-vit-base-patch16|browser-i2v/i);
	assert.doesNotMatch(read("workers/ai-image-video/src/browser-editor-ready.mjs"), /sd-turbo|clip-vit-base-patch16/i);
	withEnv("BAKE_CHATTERBOX", undefined, () => assert.equal(chatterboxBakeModels().length, 0));
	withEnv("BAKE_CHATTERBOX", "1", () => {
		assert.equal(chatterboxBakeModels().length, 1);
		assert.ok(chatterboxBakeModels()[0].bigAllow.includes("onnx/language_model_q4f16.onnx_data"));
	});
	for (const tier of ["qwen9b", "qwen4b"]) {
		const { files } = browserEditorTierFiles(tier);
		assert.ok(files.some((f) => f.includes("chatterbox")), tier);
		assert.ok(!files.some((f) => f.includes("sd-turbo")), tier);
	}
	const gemma = browserEditorTierFiles("gemma270m").files;
	assert.ok(!gemma.some((f) => f.includes("chatterbox")));
	assert.ok(!gemma.some((f) => f.includes("sd-turbo")));
});

test("each tier wants its own Qwen and wasm, and the old string kinds still map", () => {
	const nine = browserEditorTierFiles("qwen9b");
	assert.deepEqual(nine.files, BROWSER_EDITOR_BAKE_FILES);
	assert.equal(nine.wasm, QWEN9B_WASM);
	assert.ok(QWEN9B_FILES.every((f) => nine.files.includes(f)));
	const four = browserEditorTierFiles("qwen4b");
	assert.equal(four.wasm, QWEN4B_WASM);
	assert.ok(QWEN4B_FILES.every((f) => four.files.includes(f)));
	assert.ok(!four.files.some((f) => f.includes("Qwen3.5-9B")));
	assert.ok(!nine.files.some((f) => f.includes("Qwen3.5-4B")));
	assert.ok(QWEN4B_FILES.some((f) => f.endsWith("params_shard_77.bin")), "the last shard proves a finished download");
	assert.equal(browserEditorTierFiles("gemma270m").wasm, null);
	assert.deepEqual(browserEditorTarget("full"), { family: "browser-editor", tier: "qwen9b" });
	assert.deepEqual(browserEditorTarget("light"), { family: "browser-editor", tier: "gemma270m" });
	assert.deepEqual(browserEditorTarget("vision"), { family: "vision", tier: null });
	assert.deepEqual(browserEditorTarget({ family: "browser-editor", tier: "qwen4b" }), {
		family: "browser-editor",
		tier: "qwen4b",
	});
	assert.deepEqual(browserEditorTarget({ family: "vision", tier: "qwen9b" }), { family: "vision", tier: null });
	assert.deepEqual(browserEditorTarget({}), { family: "browser-editor", tier: "qwen9b" });

	const nineMissing = browserEditorMissingFiles("/no/such/models", { family: "browser-editor", tier: "qwen9b" });
	assert.ok(nineMissing.includes(QWEN9B_WASM));
	assert.ok(nineMissing.some((p) => p.includes("Qwen3.5-9B")));
	const fourMissing = browserEditorMissingFiles("/no/such/models", { family: "browser-editor", tier: "qwen4b" });
	assert.ok(fourMissing.includes(QWEN4B_WASM));
	assert.ok(fourMissing.some((p) => p.endsWith("params_shard_77.bin")));
	assert.ok(!fourMissing.some((p) => p.includes("Qwen3.5-9B")));
	const gemmaMissing = browserEditorMissingFiles("/no/such/models", { family: "browser-editor", tier: "gemma270m" });
	assert.ok(gemmaMissing.some((p) => p.includes("Qwen3-0.6B")));
	assert.ok(!gemmaMissing.some((p) => p.includes("Qwen3.5") || p.includes("wasm") || p.includes("chatterbox")));
	assert.ok(gemmaMissing.some((p) => p.includes("whisper-small.en_timestamped")));
	assert.deepEqual(browserEditorMissingFiles("/no/such/models", "light"), gemmaMissing);
	assert.deepEqual(browserEditorMissingFiles("/no/such/models", "full"), nineMissing);
	const vision = browserEditorMissingFiles("/no/such/models", "vision");
	assert.ok(vision.some((p) => p.includes("Qwen3-0.6B")));
	assert.ok(vision.some((p) => p.includes("chatterbox")));
	assert.ok(vision.some((p) => p.includes("dinov2-small.onnx")));
	assert.ok(vision.some((p) => p.includes("llama-server")));
	assert.ok(!vision.some((p) => p.includes("Qwen3.5-9B")));
	assert.ok(vision.some((p) => p.endsWith("clip-vit-b32-vision-q8.onnx")));
	assert.ok(!vision.some((p) => p.includes("cosmos")), "the retired model is not a readiness file");
	assert.deepEqual(browserEditorMissingFiles("/no/such/models", { family: "vision" }), vision);
});

test("readiness takes family and tier, and the old kind still works", () => {
	const env = {
		NODE_ENV: "test",
		WORKER_APP_BASE_URL: "https://app.example",
		SALAD_CONTROL_TOKEN: "real-control-token",
		WORKER_REST_API_KEYS: "real-key",
	};
	const four = browserEditorReady({ root: "/no/such/models", env, gpuPass: true, family: "browser-editor", tier: "qwen4b" });
	assert.equal(four.ok, false);
	assert.ok(four.problems.includes(`missing ${QWEN4B_WASM}`));
	assert.ok(!four.problems.some((p) => p.includes("Qwen3.5-9B")));
	const legacy = browserEditorReady({ root: "/no/such/models", env, gpuPass: true, kind: "light" });
	assert.ok(!legacy.problems.some((p) => p.includes("Qwen3.5")));
	assert.ok(legacy.problems.some((p) => p.includes("whisper-small")));
	const noGpu = browserEditorReady({ root: "/no/such/models", env, gpuPass: false, family: "browser-editor", tier: "gemma270m" });
	assert.ok(noGpu.problems.includes("gpu"));
});

test("one browser-editor image: no f16 requirement, both wasm paths", () => {
	const dockerfile = read("workers/browser-editor/Dockerfile");
	assert.doesNotMatch(dockerfile, /GPU_GATE_DEGRADE_AFTER_MS=0/);
	assert.match(dockerfile, /WORKER_REQUIRE_NVIDIA_SMI=1/);
	assert.doesNotMatch(dockerfile, /REQUIRE_SHADER_F16/, "the tier probe decides, not the image");
	assert.doesNotMatch(dockerfile, /node scripts\/fetch-models\.mjs/);
	assert.match(dockerfile, /ARG WORKER_IMAGE_TAG=browser-editor/);
	assert.match(dockerfile, /echo browser-editor > \/opt\/ec\/image-family/);
	assert.match(dockerfile, /QWEN9B_WASM=\/opt\/models\/mlc-wasm\/Qwen3\.5-9B-q4f16_1_cs1k-webgpu\.wasm/);
	assert.match(dockerfile, /QWEN4B_WASM=\/opt\/models\/mlc-wasm\/Qwen3\.5-4B-q4f16_1_cs1k-webgpu\.wasm/);
	assert.match(dockerfile, /EC_TRANSLATE_MODELS=\/opt\/translate-models/);
	assert.ok(!/^\s*WORKER_MAX_CONTEXTS=/m.test(dockerfile));
	for (const gone of [
		"salad-browser-editor-light/Dockerfile",
		"salad-browser-editor-vision/Dockerfile",
		"workers/browser-editor/salad-container-group.json",
		".github/workflows/build-browser-editor-light.yml",
		".github/workflows/build-browser-editor-vision.yml",
		"docs/salad-browser-editor-light.md",
	]) {
		assert.throws(() => read(gone), `${gone} is deleted`);
	}
	const workflow = read(".github/workflows/build-browser-editor.yml");
	assert.doesNotMatch(workflow, /workers\/ai-image-video\/src\/\*\*/);
	assert.match(workflow, /push: true/);
	assert.match(workflow, /cache-to: type=inline/);
	assert.match(workflow, /cancel-in-progress: true/);
	assert.match(workflow, /WORKER_IMAGE_TAG=browser-editor-sha-\$\{\{ steps\.pin\.outputs\.short \}\}/);
	const transcribe = read(".github/workflows/build-transcribe.yml");
	assert.match(transcribe, /compression-level=1/);
	assert.match(transcribe, /cache-to: type=inline/);
	assert.match(transcribe, /cancel-in-progress: true/);
	assert.doesNotMatch(read("scripts/check-client-bundle.mjs"), /salad-browser-editor-light|salad-browser-editor-vision/);
});

test("the payload script dispatches on family and tier, not the tag", () => {
	const payload = read("workers/ai-image-video/scripts/load-after-boot.sh");
	assert.match(payload, /WORKER_IMAGE_FAMILY/);
	assert.match(payload, /\/opt\/ec\/image-family/);
	assert.match(payload, /WORKER_LLM_TIER/);
	assert.match(payload, /llm-tier\.json/);
	assert.match(payload, /stamp="\$\{WORKER_PAYLOAD_STAMP:-\/var\/lib\/openreel\/image-payload\.json\}"/);
	assert.match(payload, /grep -q "\\"tier\\":\\"\$tier\\"" "\$stamp"/, "a tier change re-runs the loader");
	assert.match(payload, /MODEL_BAKE=core/);
	for (const flag of ["BAKE_QWEN9B", "BAKE_QWEN4B", "BAKE_CHATTERBOX", "BAKE_WHISPER_SMALL", "PREWARM_BROWSER_AI"]) {
		assert.match(payload, new RegExp(flag), flag);
	}
	assert.doesNotMatch(payload, /BAKE_SD_TURBO/);
	assert.match(payload, /qwen9b\)\n\t\t\t\tload_chrome 1 0 1 1 1\n/);
	assert.match(payload, /qwen4b\)\n\t\t\t\tload_chrome 0 1 1 1 1\n/);
	assert.match(payload, /gemma270m\)\n\t\t\t\tload_chrome 0 0 0 1 0\n/);
	assert.match(payload, /fetch_wasm Qwen3\.5-9B-q4f16_1_cs1k-webgpu\.wasm/);
	assert.match(payload, /fetch_wasm Qwen3\.5-4B-q4f16_1_cs1k-webgpu\.wasm/);
	assert.match(payload, /\$\{HF_MIRROR_BASE%\/\}\/mlc-wasm\/\$\{name\}/, "the mirror is tried before GitHub");
	const mirrorAt = payload.indexOf("/mlc-wasm/${name}");
	const githubAt = payload.indexOf("raw.githubusercontent.com/mlc-ai");
	assert.ok(mirrorAt > 0 && githubAt > mirrorAt, "the mirror is tried before GitHub");
	assert.match(payload, /raw\.githubusercontent\.com\/mlc-ai\/binary-mlc-llm-libs\/main\/web-llm-models\/v0_2_84\/base\/\$\{name\}/);
	// Translation on every editor tier: the old light branch skipped it.
	const editorBranch = payload.slice(payload.indexOf("\tbrowser-editor)\n"), payload.indexOf("esac\n\nmkdir"));
	assert.match(editorBranch, /\t\tinstall_translation\n\t\t;;/);
	// The Clore vision image's branch stays until the Salad vision image ships.
	assert.match(payload, /\tvision\)\n/);
	assert.match(payload, /load_chrome 0 0 1 1 1\n/);
	assert.match(payload, /INCLUDE_LLM=1/);
	assert.match(payload, /bake-vision-weights\.sh/);
	assert.doesNotMatch(payload, /browser-editor-light/);
	const mirror = read(".github/workflows/mirror-models.yml");
	for (const flag of ["BAKE_QWEN9B", "BAKE_QWEN4B", "BAKE_CHATTERBOX", "BAKE_WHISPER_SMALL"]) {
		assert.match(mirror, new RegExp(`${flag}: "1"`), flag);
	}
	assert.match(mirror, /mlc-wasm/);
	assert.match(mirror, /Qwen3\.5-9B-q4f16_1_cs1k-webgpu\.wasm Qwen3\.5-4B-q4f16_1_cs1k-webgpu\.wasm/);
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	assert.doesNotMatch(bake, /cosmos/i);
	for (const name of ["clip-vit-b32-vision-q8.onnx", "clip-vit-b32-text-q8.onnx", "clip-vit-b32.tokenizer.json"]) {
		assert.ok(bake.includes(`/opt/vision-index/${name}`), `bake script fetches ${name}`);
	}
	const ocr = read("workers/ai-image-video/src/text-ocr.mjs");
	for (const name of ["ppocr-v4-det.onnx", "ppocr-v4-rec.onnx", "ppocr-keys-v1.txt", "ppocr-v3-en-rec.onnx", "ppocr-en-dict.txt"]) {
		assert.ok(bake.includes(`/opt/vision-index/${name}`), `bake script fetches ${name}`);
		assert.ok(ocr.includes(name), `text-ocr.mjs knows ${name}`);
	}
});

test("a placeholder REST key does not make the replica ready", () => {
	assert.equal(secretConfigured(""), false);
	assert.equal(secretConfigured("<set-in-salad-portal>"), false);
	assert.equal(secretConfigured("real-key"), true);
	const check = browserEditorReady({
		root: "/no/such/models",
		env: {
			NODE_ENV: "test",
			WORKER_APP_BASE_URL: "https://app.example",
			SALAD_CONTROL_TOKEN: "<control-token>",
			WORKER_REST_API_KEYS: "<set-in-salad-portal>",
		},
		gpuPass: true,
	});
	assert.equal(check.ok, false);
	assert.ok(check.problems.includes("SALAD_CONTROL_TOKEN"));
	assert.ok(check.problems.includes("WORKER_REST_API_KEYS"));
	assert.ok(check.problems.some((p) => p.startsWith("missing ")));
	const clore = browserEditorReady({
		root: "/no/such/models",
		env: {
			NODE_ENV: "test",
			WORKER_APP_BASE_URL: "https://app.example",
			SALAD_CONTROL_TOKEN: "real-control-token",
			WORKER_REST_API_KEYS: "<set-in-salad-portal>",
		},
		gpuPass: true,
	});
	assert.equal(clore.problems.includes("SALAD_CONTROL_TOKEN"), false);
	assert.equal(clore.problems.includes("WORKER_REST_API_KEYS"), false);
});

test("the editor and vision families keep three Chrome users", async () => {
	const { editorPoolPolicy, EDITOR_IMAGE_USER_SLOTS } = await import(
		"../workers/ai-image-video/src/config.mjs"
	);
	assert.equal(EDITOR_IMAGE_USER_SLOTS, 3);
	const editor = editorPoolPolicy({ family: "browser-editor", maxContexts: 8, maxContextsPinned: false });
	assert.equal(editor.maxContexts, 3);
	assert.equal(editor.keepChrome, true);
	const vision = editorPoolPolicy({ family: "vision", maxContexts: 1, maxContextsPinned: false });
	assert.equal(vision.maxContexts, 3);
	assert.equal(vision.keepChrome, false);
	const pinned = editorPoolPolicy({ family: "browser-editor", maxContexts: 1, maxContextsPinned: true });
	assert.equal(pinned.maxContexts, 1);
	const comfy = editorPoolPolicy({ family: "ai-image-video", maxContexts: 2, maxContextsPinned: false });
	assert.equal(comfy.keepChrome, false);
	assert.equal(comfy.maxContexts, 2);
	// The old boolean form still answers the same.
	assert.deepEqual(
		editorPoolPolicy({ browserEditor: true, browserEditorVision: false, maxContexts: 8, maxContextsPinned: false }),
		editor,
	);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /if \(config\.keepChrome\) return/);
	assert.match(controller, /config\.keepChrome &&/);
	assert.match(read("workers/ai-image-video/src/context-pool.mjs"), /if \(config\.keepChrome\) return/);
	assert.match(read("workers/ai-image-video/src/rest.mjs"), /!config\.keepChrome/);
});

test("an image that baked Gemma in place of Qwen 0.6B is still ready", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { dirname, join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "editor-bake-"));
	try {
		const legacy = "lmstudio-community/gemma-3-270m-it-GGUF/resolve/main/gemma-3-270m-it-Q4_K_M.gguf";
		const qwen = "unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf";
		const target = { family: "browser-editor", tier: "gemma270m" };
		for (const rel of browserEditorTierFiles("gemma270m").files) {
			if (rel === qwen) continue;
			mkdirSync(dirname(join(root, rel)), { recursive: true });
			writeFileSync(join(root, rel), "x");
		}
		assert.deepEqual(browserEditorMissingFiles(root, target), [qwen], "neither file: the Qwen file is missing");
		mkdirSync(dirname(join(root, legacy)), { recursive: true });
		writeFileSync(join(root, legacy), "x");
		assert.deepEqual(browserEditorMissingFiles(root, target), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
