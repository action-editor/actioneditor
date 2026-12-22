import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { workerJobWriteGate } from "../lib/fleet/job-claim";
import { assignForInstance } from "../lib/fleet/scheduler";
import type { MachineView, PendingJob } from "../lib/fleet/types";
import {
	VISION_ORPHAN_AFTER_MS,
	orphanSaladJobs,
	visionClaimIsLive,
	visionReplicaReady,
	visionResumeFromResult,
} from "../lib/fleet/vision-replica";
import { coverageWarnings, fleetCoverage } from "../lib/fleet/coverage";
import { saladControlUrl } from "../lib/fleet/worker-heartbeat";
import { SIDECAR_FEATURES } from "../lib/fleet/features";
import { CLIP_WEIGHTS_REVISION } from "../lib/source/vision/shared/clip-input";
import { TEXT_EMBED_FILES } from "../lib/text-embed/shared/recipe";
import {
	VISION_CUDA_FILES,
	VISION_IMAGE_ALL_FILES,
	VISION_IMAGE_FILES,
	visionCudaAvailable,
	visionMissingFiles,
	CUDA_START_FAILURES,
	nextLlmServing,
	visionCpuCaptionsAllowed,
	visionLlmBackend,
	visionReadiness,
	visionToolNeedsLlm,
} from "../workers/ai-image-video/src/vision-ready.mjs";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const now = Date.now();

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "salad",
		status: "ready",
		enabled: true,
		controlUrl: null,
		controlToken: null,
		maxContexts: 1,
		gpuMode: "llm",
		contexts: 0,
		lastSeenAt: now,
		priceUsdPerHour: null,
		gpuModel: "RTX 3060",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 12,
		cpuCores: 4,
		cpuModel: null,
		countryCode: null,
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: now,
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

const visionBox = (id: string, extra: Partial<MachineView> = {}) =>
	machine({
		instanceId: id,
		imageFamily: "vision",
		imageTag: "vision-sha-abc1234",
		features: { llm_qwen38_vision: "pass", vision_index: "pass", face_compare: "pass" },
		...extra,
	});

test("the image bakes every file the readiness list checks and never downloads at boot", () => {
	const dockerfile = read("workers/vision/Dockerfile");
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	const sources = `${dockerfile}\n${bake}`;
	assert.doesNotMatch(dockerfile, /[Ww]hisper/, "transcription stays off this image");
	for (const path of VISION_IMAGE_ALL_FILES) {
		const base = path.split("/").pop() as string;
		assert.ok(
			sources.includes(path) || sources.includes(base) || (path === "/usr/bin/ffmpeg" && /\bffmpeg\b/.test(dockerfile)),
			`nothing bakes ${path}`,
		);
	}
	assert.match(dockerfile, /FROM ghcr\.io\/ggml-org\/llama\.cpp:server-cuda-\$\{LLAMA_CPP_VERSION\} AS llama/);
	assert.match(dockerfile, /mv \/opt\/llama-stage\/llama-server \/opt\/llama\/llama-server-cuda/);
	assert.match(dockerfile, /echo vision > \/opt\/ec\/image-family/);
	assert.match(dockerfile, /: > \/opt\/ec\/no-language-mode/);
	assert.match(dockerfile, /WORKER_NO_CHROME=1/);
	assert.match(dockerfile, /--mount=type=secret,id=hf_token/, "the HF token is a mounted secret, never a layer");
	for (const absent of ["playwright install", "/root/onstart.sh", "bash scripts/load-after-boot.sh"]) {
		assert.ok(!dockerfile.includes(absent), `vision image must not carry ${absent}`);
	}
	assert.match(dockerfile, /rm -f .*load-after-boot\.sh .*stage-nvidia-gl\.sh .*clore-onstart\.sh/);
	assert.match(dockerfile, /CMD \["node", "\/app\/vision\/src\/boot\.mjs"\]/);
	// Weights before source, so a worker edit rebuilds only the tail.
	assert.ok(dockerfile.indexOf("bake-vision-weights.sh") < dockerfile.indexOf("COPY workers/ai-image-video/src ./src"));
});

test("the ONNX index prefers the card and keeps the CPU; CLIP stays on the CPU so a box matches a tab", () => {
	const dockerfile = read("workers/vision/Dockerfile");
	assert.match(dockerfile, /^FROM nvidia\/cuda:12\.8\.1-cudnn-runtime-ubuntu24\.04$/m, "the plain runtime base has no cuDNN and the CUDA provider refuses to load without it");
	assert.ok(!/FROM nvidia\/cuda:12\.8\.1-runtime-ubuntu24\.04/.test(dockerfile));
	assert.match(dockerfile, /^RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev$/m, "the install is the one that builds today");
	assert.match(dockerfile, /ONNXRUNTIME_NODE_INSTALL=cuda12 npm rebuild onnxruntime-node \|\| true/, "a second try at the provider, never a failed build");
	assert.match(dockerfile, /\|\| echo "WARN: onnxruntime CUDA provider or cuDNN missing; the ONNX index will run on the CPU"/);
	assert.doesNotMatch(dockerfile, /COSMOS/i, "the retired model's weights are not baked");
	assert.ok(!/\btest -[se] /.test(dockerfile), "no hard check on the card path");
	assert.deepEqual([...VISION_CUDA_FILES], [
		"/app/ai-image-video/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so",
		"/usr/lib/x86_64-linux-gnu/libcudnn.so.9",
	]);
	assert.ok(!VISION_IMAGE_ALL_FILES.some((p) => VISION_CUDA_FILES.includes(p)), "the card path is not a readiness file");
	assert.equal(visionCudaAvailable(() => true), true);
	assert.equal(visionCudaAvailable((p) => !p.endsWith("libcudnn.so.9")), false);
	assert.equal(visionReadiness({ gpuOk: true, llmReady: true, missing: [] }).ok, true, "a box without the provider still takes jobs");
	// From 1.27 the default GPU package is the CUDA 13 build: on this CUDA
	// 12.8 base the provider is on disk but cannot load (vision-sha-9ee8c42,
	// onnxruntime-node 1.31.1, ran on the CPU with cudaFiles true).
	const pkg = JSON.parse(read("workers/ai-image-video/package.json")) as { dependencies: Record<string, string> };
	assert.match(pkg.dependencies["onnxruntime-node"], /^1\.2[2-6]\.\d+$/, "an exact onnxruntime-node release whose GPU package is built for CUDA 12.8");
	const embed = read("workers/ai-image-video/src/segment-embed.mjs");
	assert.match(embed, /export function segmentBackend\(\)/);
	assert.match(embed, /error: now\.error/, "a load failure reaches /readyz, Salad shows no container logs");
	// The 8-bit CLIP files give the tab's numbers only on the CPU provider.
	assert.match(embed, /label: "clip-vision", wantCard: false/);
	assert.doesNotMatch(embed, /wantCard: true/);
	assert.doesNotMatch(embed, /cosmos/i);
	assert.match(read("workers/ai-image-video/src/ort-session.mjs"), /executionProviders: \[\{ name: "cuda", deviceId: 0 \}, "cpu"\]/);
	const server = read("workers/vision/src/server.mjs");
	assert.match(server, /clip: segmentBackend\(\),\s*cudaFiles: visionCudaAvailable\(\),/, "/readyz says whether CLIP loaded");
	assert.match(server, /segmentsClip: segmentsClipReady\(\) \? "1" : "0",/, "the heartbeat says this box takes sentence work");
	// The three CLIP files are readiness files, fetched at one pinned revision.
	const clip = VISION_IMAGE_ALL_FILES.filter((p) => p.includes("clip-vit-b32"));
	assert.equal(clip.length, 3);
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	for (const path of clip) assert.ok(bake.includes(path.split("/").pop() as string), `${path} is baked`);
	assert.ok(bake.includes(CLIP_WEIGHTS_REVISION), "the bake pins the revision the tab loads");
	// bge-small-en-v1.5 (card meaning vectors, meaning search queries): two
	// readiness files, fetched at the revision the tab loads, checked by
	// SHA-256, reported to /readyz and as `textEmbed` in the heartbeat.
	assert.match(server, /textEmbed: textEmbedFilesReady\(\),/, "/readyz says whether the text model's files are there");
	assert.match(server, /textEmbed: textEmbedFilesReady\(\) \? "1" : "0",/, "the heartbeat says this box embeds cards");
	const text = VISION_IMAGE_ALL_FILES.filter((p) => p.includes("bge-small-en-v1.5"));
	assert.deepEqual([...text].sort(), ["/opt/vision-index/bge-small-en-v1.5.onnx", "/opt/vision-index/bge-small-en-v1.5.vocab.txt"]);
	for (const path of text) assert.ok(bake.includes(path), `${path} is baked`);
	for (const file of Object.values(TEXT_EMBED_FILES)) {
		assert.ok(bake.includes(`resolve/${file.revision}`), "the bake pins the revision the tab loads");
		assert.ok(bake.includes(`${file.sha256}  `), `${file.path} is checked by its SHA-256`);
		assert.ok(bake.includes(file.path.split("/").pop() as string), `${file.path} is fetched`);
	}
	// A card job is left alone while the files are missing.
	assert.match(server, /\(job\.tool !== EMBED_CARDS_TOOL \|\| textEmbedFilesReady\(\)\)/);
});

test("the boot pins the family, the instance id prefix and no Chrome", () => {
	const boot = read("workers/vision/src/boot.mjs");
	assert.match(boot, /process\.env\.WORKER_IMAGE_FAMILY \|\|= "vision"/);
	assert.match(boot, /salad-vision-\$\{process\.env\.SALAD_MACHINE_ID\}/);
	assert.match(boot, /process\.env\.SALAD_MACHINE_ID = ""/);
	assert.match(boot, /WORKER_NO_CHROME = "1"/);
	const server = read("workers/vision/src/server.mjs");
	assert.match(server, /family: "vision"/);
	assert.match(server, /faceCompare: faceCompareReady\(\) \? "1" : "0"/);
	assert.doesNotMatch(server, /\bstt:/);
	assert.match(server, /"\/control\/compare"/);
	assert.match(server, /"\/control\/translate"/);
	assert.match(server, /if \(CONTROL_URL\) params\.controlUrl = CONTROL_URL/);
	assert.match(server, /startLlm\(\{ wait: false, withMmproj: true, cpu: backend === "cpu" \}\)/);
});

test("the workflow builds from the repo root, pins the tag and publishes vision-image.json", () => {
	const wf = read(".github/workflows/build-vision.yml");
	assert.match(wf, /file: \.\/workers\/vision\/Dockerfile/);
	assert.match(wf, /action-editor-vision/);
	assert.match(wf, /type=raw,value=vision\n\s+type=sha,prefix=vision-sha-/);
	assert.match(wf, /WORKER_IMAGE_TAG=vision-sha-\$\{\{ steps\.pin\.outputs\.short \}\}/);
	assert.match(wf, /hf_token=HF_TOKEN/);
	assert.match(wf, /vision-image\.json/);
	assert.match(wf, /compression=gzip,compression-level=1/);
	assert.match(wf, /- "workers\/ai-image-video\/src\/\*\*"/, "Salad has no runtime pack: a source edit rebuilds this image");
	assert.match(wf, /vars\.SALAD_BUILD_RUNNER/);
	const group = JSON.parse(read("workers/vision/salad-container-group.json"));
	assert.equal(group.container.environment_variables.WORKER_IMAGE_FAMILY, "vision");
	assert.ok("WORKER_CONTROL_URL" in group.container.environment_variables);
	assert.equal(group.startup_probe.http.path, "/readyz");
	assert.equal(group.networking.port, 3000);
});

test("readiness lists every missing or undersized file", () => {
	const present = new Set(VISION_IMAGE_ALL_FILES);
	assert.deepEqual(visionMissingFiles((p: string) => present.has(p), () => 30_000_000), []);
	present.delete("/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf");
	assert.deepEqual(visionMissingFiles((p: string) => present.has(p), () => 30_000_000), [
		"/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
	]);
	// A login page where the nudity model should be.
	assert.deepEqual(
		visionMissingFiles((p: string) => VISION_IMAGE_ALL_FILES.includes(p), (p: string) => (p.includes("marqo-nsfw") ? 47_000 : 30_000_000)),
		["/opt/nsfw/marqo-nsfw-384.onnx"],
	);
	assert.ok(VISION_IMAGE_FILES.llama.includes("/opt/llama/llama-server-cuda"));
	assert.deepEqual(visionReadiness({ gpuOk: true, llmReady: true, missing: [] }), { ok: true, problems: [], gpu: true, llmServing: true });
	assert.deepEqual(visionReadiness({ gpuOk: false, llmReady: false, missing: [] }), { ok: true, problems: [], gpu: false, llmServing: false }, "the card and llama-server are status");
	assert.deepEqual(visionReadiness({ gpuOk: false, llmReady: false, missing: ["/x"] }).problems, ["missing /x"]);
});

test("llama-server runs on the card, on the CPU only when allowed, and a busy server does not flap", () => {
	const pick = (gpuOk: boolean, cudaFailures: number, cpuCaptions: boolean) => visionLlmBackend({ gpuOk, cudaFailures, cpuCaptions });
	assert.equal(pick(true, 0, false), "cuda");
	assert.equal(pick(true, CUDA_START_FAILURES - 1, false), "cuda");
	assert.equal(pick(true, CUDA_START_FAILURES, false), null, "a card that keeps failing is set aside");
	assert.equal(pick(true, CUDA_START_FAILURES, true), "cpu");
	assert.equal(pick(false, 0, false), null, "no captions on the CPU until they are turned on");
	assert.equal(pick(false, 0, true), "cpu");
	assert.equal(visionCpuCaptionsAllowed({} as NodeJS.ProcessEnv), false);
	assert.equal(visionCpuCaptionsAllowed({ VISION_CPU_CAPTIONS: "1" } as unknown as NodeJS.ProcessEnv), true);

	for (const tool of ["media_understand", "queue_qc_render", "source_index_moments"]) assert.equal(visionToolNeedsLlm(tool), true, tool);
	for (const tool of ["source_index_vision", "source_index_segments", "source_search_vision"]) assert.equal(visionToolNeedsLlm(tool), false, tool);

	let s = nextLlmServing({ serving: false, misses: 0 }, { ok: true, alive: true });
	assert.deepEqual(s, { serving: true, misses: 0 });
	s = nextLlmServing(s, { ok: false, alive: true });
	s = nextLlmServing(s, { ok: false, alive: true });
	assert.equal(s.serving, true, "two missed checks on a live process");
	s = nextLlmServing(s, { ok: false, alive: true });
	assert.equal(s.serving, false, "the third ends it");
	assert.equal(nextLlmServing({ serving: true, misses: 0 }, { ok: false, alive: false }).serving, false, "a dead process ends it at once");
	assert.equal(nextLlmServing({ serving: false, misses: 0 }, { ok: false, alive: true }).serving, false, "still loading is not serving");
});

test("the server reports what answers now and refuses a llama job while it is down", () => {
	const src = read("workers/vision/src/server.mjs");
	assert.match(src, /vision: llmVisionReady\(\) && llmState\.serving \? "1" : "0"/);
	assert.match(src, /accept: \(job\) => isVisionDispatchTool\(job\.tool\) && \(!visionToolNeedsLlm\(job\.tool\) \|\| llmState\.serving\)/);
	const llm = read("workers/ai-image-video/src/llm-runtime.mjs");
	assert.match(llm, /CUDA_VISIBLE_DEVICES: ""/, "the CPU run hides the card");
	assert.match(llm, /--no-mmproj-offload/);
});

test("a running vision pass whose box went quiet is offered with adoptFrom and resume", () => {
	const old = visionBox("salad-vision-old", { lastSeenAt: now - VISION_ORPHAN_AFTER_MS - 1 });
	const fresh = visionBox("salad-vision-new");
	const stale = new Date(now - VISION_ORPHAN_AFTER_MS - 1).toISOString();
	const rows = [
		{
			id: "v1",
			user_id: "u1",
			tool: "source_index_vision",
			args: { files: [{ provider: "supabase", fileId: "a" }, { provider: "supabase", fileId: "b" }] },
			instance_id: "salad-vision-old",
			created_at: new Date(now - 600_000).toISOString(),
			updated_at: stale,
			result: { partial: true, doneFiles: [{ provider: "supabase", fileId: "a" }] },
		},
		{
			id: "v2",
			user_id: "u1",
			tool: "media_understand",
			args: {},
			instance_id: "salad-vision-new",
			created_at: new Date(now - 60_000).toISOString(),
			updated_at: new Date(now - 10_000).toISOString(),
		},
		{
			id: "v3",
			user_id: "u2",
			tool: "source_index_segments",
			args: {},
			instance_id: null,
			created_at: new Date(now - 60_000).toISOString(),
			updated_at: new Date(now - 5_000).toISOString(),
		},
		{
			id: "t1",
			user_id: "u1",
			tool: "source_transcribe",
			args: { url: "u" },
			instance_id: "salad-transcribe-gone",
			created_at: new Date(now - 600_000).toISOString(),
			updated_at: new Date(now - 4 * 60_000).toISOString(),
		},
	];
	const orphans = orphanSaladJobs(rows, [old, fresh], now);
	assert.deepEqual(orphans.vision.map((j) => j.id), ["v1"], "only the dead box's job; a live holder and recent progress are kept");
	assert.equal(orphans.vision[0].args.__adoptFrom, "salad-vision-old");
	assert.deepEqual(orphans.vision[0].args.resume, { files: [{ provider: "supabase", fileId: "a" }] });
	assert.equal(orphans.vision[0].status, "running");
	assert.deepEqual(orphans.transcribe.map((j) => j.id), ["t1"]);
	const restarted = orphanSaladJobs(
		[{ ...rows[1], id: "v4", updated_at: stale }],
		[old, fresh],
		now,
	);
	assert.deepEqual(restarted.vision.map((j) => j.id), ["v4"], "a replica back from a restart heartbeats under the same id and its job is offered");
	assert.equal(restarted.vision[0].args.__adoptFrom, "salad-vision-new");
	assert.equal(visionClaimIsLive("salad-vision-new", [fresh], now, now - 10_000), true, "a claim beat holds the job");
	assert.equal(visionClaimIsLive("salad-vision-new", [fresh], now, now - 10 * 60_000), false, "a replica back from a restart heartbeats under the same id and no longer holds its job");
	assert.equal(visionClaimIsLive("salad-vision-old", [old], now, now - 10 * 60_000), false);
	assert.equal(visionClaimIsLive(null, [], now, now - 10_000), true, "recent progress from a tab is live");
	assert.equal(visionReplicaReady([fresh], now), true);
	assert.equal(visionReplicaReady([old], now), true, "presence is the 90 s window, not the orphan window");
	assert.equal(visionResumeFromResult({ ok: true, files: [] }), null);
	assert.equal(visionResumeFromResult({ partial: true, doneFiles: [] }), null);
	assert.deepEqual(
		visionResumeFromResult({ partial: true, doneFiles: [], doneWindows: { "supabase::b": [0, 4, 8], "noseparator": [1], "supabase::c": [] } }),
		{ files: [], windows: { "supabase::b": [0, 4, 8] } },
		"the window starts saved inside the file in flight travel with the resume",
	);
	assert.deepEqual(
		visionResumeFromResult({ partial: true, doneFiles: [{ provider: "supabase", fileId: "a" }], doneWindows: { "supabase::b": [0, "x", 4] } }),
		{ files: [{ provider: "supabase", fileId: "a" }], windows: { "supabase::b": [0, 4] } },
	);
});

test("an index pass's reach inside the file travels with the resume", () => {
	assert.deepEqual(
		visionResumeFromResult({ partial: true, doneFiles: [], doneStills: { "supabase::b": 120, nokey: 4 }, doneText: { "supabase::b": 300, "supabase::c": "x" } }),
		{ files: [], stills: { "supabase::b": 120 }, text: { "supabase::b": 300 } },
	);
	assert.deepEqual(visionResumeFromResult({ partial: true, doneFiles: [], doneStills: { "supabase::b": 0 } }), { files: [], stills: { "supabase::b": 0 } });
	assert.equal(visionResumeFromResult({ partial: true, doneFiles: [], doneStills: {} }), null);
});

test("the scheduler hands an orphaned vision pass to a vision replica, the box that lost it included", () => {
	const fresh = visionBox("salad-vision-new");
	const orphan: PendingJob = {
		id: "v1",
		userId: "u1",
		tool: "source_index_vision",
		args: { files: [{ provider: "supabase", fileId: "b" }], __adoptFrom: "salad-vision-old", resume: { files: [] } },
		createdAt: now - 600_000,
		status: "running",
	};
	const base = {
		instanceId: "salad-vision-new",
		machine: fresh,
		machines: [fresh],
		occupancy: [],
		interactiveJobs: [],
		backgroundJobs: [],
		orphanVisionJobs: [orphan],
		now,
		quantumJobs: 3,
		quantumSec: 60,
	};
	const out = assignForInstance(base);
	assert.deepEqual(out.comfyJobs.map((j) => j.jobId), ["v1"]);
	assert.equal(out.comfyJobs[0].args.__adoptFrom, "salad-vision-old");
	const self = assignForInstance({
		...base,
		orphanVisionJobs: [{ ...orphan, args: { ...orphan.args, __adoptFrom: "salad-vision-new" } }],
	});
	assert.deepEqual(self.comfyJobs.map((j) => j.jobId), ["v1"], "a replica back from a restart takes its own job back");
	const pinned = assignForInstance({
		...base,
		orphanVisionJobs: [{ ...orphan, args: { ...orphan.args, __instanceId: "salad-vision-old" } }],
	});
	assert.deepEqual(pinned.comfyJobs.map((j) => j.jobId), ["v1"], "a pin does not strand an orphan");
	const editor = machine({
		instanceId: "clore-9",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-1",
		llmTier: "qwen9b",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass" },
	});
	const onEditor = assignForInstance({ ...base, instanceId: "clore-9", machine: editor, machines: [editor, fresh] });
	assert.deepEqual(onEditor.comfyJobs, [], "orphans go through the vision family only");
});

test("the holder gate lets an adopting box through and keeps everyone else out", () => {
	assert.deepEqual(
		workerJobWriteGate({ nextStatus: "running", rowStatus: "running", heldBy: "old", caller: "new" }),
		{ action: "skip" },
	);
	assert.deepEqual(
		workerJobWriteGate({ nextStatus: "running", rowStatus: "running", heldBy: "old", caller: "new", adoptFrom: "old" }),
		{ action: "write", statuses: ["pending", "running"] },
	);
	assert.deepEqual(
		workerJobWriteGate({ nextStatus: "running", rowStatus: "running", heldBy: "other", caller: "new", adoptFrom: "old" }),
		{ action: "skip" },
		"adopting from a box that no longer holds the row is refused",
	);
	const route = read("app/api/worker/jobs/route.ts");
	const gateAt = route.indexOf("const gate = workerJobWriteGate({");
	const persistAt = route.indexOf("await persistTranscribeJob(supabase, {");
	assert.ok(gateAt > 0 && persistAt > 0 && gateAt < persistAt, "the gate runs before the transcript write");
	assert.match(route, /adoptFrom: body\.adoptFrom \?\? null,/);
	assert.match(route, /isSaladTranscribeTool\(String\(row\.tool\)\) \|\| isSaladVisionTool\(String\(row\.tool\)\)/);
	assert.match(route, /body\.segmentChunk &&\s*row\?\.tool === "source_index_segments"/);
	assert.match(route, /persistSegmentChunk\(\{/);
	const segments = read("lib/source/vision/segments.ts");
	assert.match(segments, /if \(file\.chunked === true \|\| file\.resumed === true\) continue;/);
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /orphanSaladJobs\(/);
	assert.match(pending, /orphanVisionJobs,/);
	assert.match(pending, /\.in\("tool", \[\.\.\.SALAD_TRANSCRIBE_TOOLS, \.\.\.SALAD_VISION_TOOLS\]\)/);
});

test("face_compare is a feature the heartbeat stamps and the compare prefers", () => {
	assert.ok((SIDECAR_FEATURES as readonly string[]).includes("face_compare"));
	const hb = read("lib/fleet/worker-heartbeat.ts");
	assert.match(hb, /const faceCompare = p\.get\("faceCompare"\);/);
	assert.match(hb, /feature: "face_compare",/);
	assert.match(hb, /row\.control_url = controlUrl;/);
	const editor = readSource("lib/mcp/tools/editor.ts");
	// The compare asks a box for the model, by the feature the box reports, and for no bundle.
	assert.ok(editor.indexOf('pickIdleControlBox({ needFeature: "face_compare" })') > 0);
	assert.doesNotMatch(editor, /pickIdleControlBox\(\{ needFeature: "comfy_talking_scene" \}\)/);
	const features = read("lib/fleet/features.ts");
	assert.match(features, /editor_compare_media: "face_compare",/);
	assert.match(read("lib/fleet/editor-vision-fallback.ts"), /case "editor_compare_media":\s*return up\.filter\(\(m\) => featurePasses\(m, "face_compare"\)\);/);
	assert.doesNotMatch(read("lib/fleet/coverage.ts"), /passes\(m, "face_compare"\) \|\| passes\(m, "comfy_talking_scene"\)/);
	assert.equal(saladControlUrl("salad-vision-1", "https://group.salad.cloud/"), "https://group.salad.cloud");
	assert.equal(saladControlUrl("clore-1", "https://group.salad.cloud/"), null);
	assert.equal(saladControlUrl("salad-vision-1", "javascript:alert(1)"), null);
	assert.equal(saladControlUrl("salad-vision-1", ""), null);
});

test("the coverage report names the classes nobody covers", () => {
	const comfy = machine({
		instanceId: "clore-3090",
		provider: "clore",
		imageFamily: "ai-image-video",
		imageTag: "ai-image-video-sha-1",
		features: { comfy_install: "pass", comfy_talking_scene: "pass", face_compare: "pass" },
	});
	const gemma = machine({
		instanceId: "clore-gemma",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-1",
		llmTier: "gemma270m",
		features: { llm_gemma270m: "pass" },
	});
	const gaps = coverageWarnings([comfy, gemma], now);
	assert.ok(gaps.some((g) => g.startsWith("no box can take Language")), gaps.join("\n"));
	assert.ok(gaps.some((g) => g.startsWith("no box can take Vision")));
	assert.ok(gaps.some((g) => g.startsWith("no box can take Transcription")));
	assert.ok(!gaps.some((g) => g.includes("ComfyUI")));
	assert.ok(!gaps.some((g) => g.includes("Face compare")), "the Comfy box reports a face recognition model");
	// The MuseTalk bundle by itself no longer counts: the box must report the model.
	const noModel = machine({ ...comfy, instanceId: "clore-3090-b", features: { comfy_install: "pass", comfy_talking_scene: "pass" } });
	assert.ok(coverageWarnings([noModel, gemma], now).some((g) => g.includes("Face compare")));
	const nineB = machine({
		instanceId: "clore-9b",
		provider: "clore",
		imageFamily: "browser-editor",
		imageTag: "browser-editor-sha-1",
		llmTier: "qwen9b",
		features: { llm_qwen9b: "pass", stt_whisper: "pass" },
	});
	assert.deepEqual(coverageWarnings([comfy, nineB], now), [], "one Comfy box and one 9B editor cover everything");
	const rows = fleetCoverage([visionBox("salad-vision-1")], now);
	assert.deepEqual(rows.find((r) => r.work.startsWith("Vision"))?.by, ["salad-vision-1"]);
	assert.deepEqual(rows.find((r) => r.work.startsWith("Face"))?.by, ["salad-vision-1"]);
	const dead = visionBox("salad-vision-dead", { lastSeenAt: now - 10 * 60_000 });
	assert.ok(coverageWarnings([dead], now).length >= 6, "a silent box covers nothing");
});

test("the build context lets the vision tree through and the token comes from the environment", () => {
	const ignore = readFileSync(join(process.cwd(), ".dockerignore"), "utf8");
	assert.match(ignore, /^!workers\/vision\/$/m, "run #2 failed with \"/salad-vision/src\": not found");
	assert.match(ignore, /^!workers\/vision\/\*\*$/m);
	assert.doesNotMatch(ignore, /salad-browser-editor-(light|vision)/, "deleted trees are not listed");
	const wf = readFileSync(join(process.cwd(), ".github/workflows/build-vision.yml"), "utf8");
	assert.match(wf, /secret-envs: \|\n\s+hf_token=HF_TOKEN/);
	assert.match(wf, /HF_TOKEN: \$\{\{ secrets\.HF_TOKEN \}\}/);
	assert.doesNotMatch(wf, /hf_token=\$\{\{ secrets\.HF_TOKEN \}\}/, "an unset secret in `secrets:` warns and is dropped");
});

test("the running result carries saved row counts on to the next holder", () => {
	const resume = visionResumeFromResult({
		partial: true,
		doneStills: { "Campaign::f1": 28 },
		doneCounts: { "Campaign::f1": { faces: 12, appearance: 8, objects: 3, text: 0, junk: "x" } },
	});
	assert.deepEqual(resume?.counts, { "Campaign::f1": { faces: 12, appearance: 8, objects: 3, text: 0 } });
});
