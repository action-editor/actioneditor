/**
 * salad-model-bake.test.ts — the baked weights match what the runtime requests.
 *
 * Two failure modes this guards, both of which shipped green builds before:
 *
 *  1. A weight the app now depends on is simply not in the bake, so a Salad job
 *     falls through to huggingface.co and hits the datacenter 403.
 *  2. A weight IS baked but under a path the runtime never asks for. The
 *     talking-portrait pack did this: files landed under `joyvasa/` in the
 *     Hugging Face layout while the loader asked its own origin for flat
 *     filenames. Every download succeeded, `resolvePackKind` returned "none",
 *     and the feature reported that no model pack was installed.
 *
 * These are string-level checks rather than a real bake — downloading 2.5GB in a
 * unit test is not on — so they assert the two lists agree, which is the part
 * that drifts.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_REPOS } from "../workers/ai-image-video/src/stack-plan.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), "utf8");

const fetchModels = read("workers/ai-image-video/scripts/fetch-models.mjs");
const verifyModels = read("workers/ai-image-video/scripts/verify-models.mjs");
const stackPlan = read("workers/ai-image-video/src/stack-plan.mjs");
const localModels = read("workers/ai-image-video/src/local-models.mjs");
/** One inventory. Bake/verify scripts must not grow a second copy of this table. */
const inventory = stackPlan;
const dockerfile = read("workers/ai-image-video/Dockerfile");
const modelPack = read(
	"packages/actioneditor-editor/services/browser-talking-portrait/pipeline/model-pack.ts",
);

// ── SD-Turbo is gone from the bake ───────────────────────────────────────────

{
	// Removed 2026-11-21 for its licence: no picture is drawn in a tab or in box
	// Chrome, so the graphs, the CLIP tokenizer that fed them and the flat I2V
	// pack hard-linked from them must not come back into any image or the mirror.
	for (const gone of [
		"schmuell/sd-turbo-ort-web",
		"Xenova/clip-vit-base-patch16",
		'id: "sd-turbo"',
		'id: "clip-tokenizer"',
		"browser-i2v",
	]) {
		assert.ok(
			!inventory.includes(gone),
			`${gone} left the product with SD-Turbo and must not be in the bake table`,
		);
	}
	for (const [name, source] of [
		["stack-plan.mjs", stackPlan],
		["fetch-models.mjs", fetchModels],
		["verify-models.mjs", verifyModels],
		["Dockerfile", dockerfile],
		[".github/workflows/build-ai-image-video.yml", read(".github/workflows/build-ai-image-video.yml")],
		[".github/workflows/build-browser-editor.yml", read(".github/workflows/build-browser-editor.yml")],
	] as const) {
		assert.ok(
			!/BAKE_SD_TURBO|bakesSdTurbo|sdTurboBakeModels/.test(source),
			`${name} still carries the SD-Turbo bake flag`,
		);
	}
}

// ── ORT's own wasm comes from our origin, not from a CDN ────────────────────

// A model download used to die the moment the first session was created —
// "Invalid URL", raised by an XMLHttpRequest, right after the weights finished
// downloading. That is ORT loading its wasm, not the model: inside a worker
// built by the bundler there is no base URL against which its default relative
// filenames resolve, so it reached for jsDelivr with a URL it could not build.
// Every worker that opens an ORT session therefore has to name the vendored copy.
{
	const ortAsyncify = read(
		"packages/actioneditor-editor/services/browser-ai/ort-asyncify.ts",
	);
	assert.match(
		ortAsyncify,
		/export function ortWebGpuWasmPrefix/,
		"the wasm prefix must be shared rather than spelled out per call site",
	);
	// Absolute: a root-relative path is exactly what a worker cannot resolve.
	assert.match(ortAsyncify, /location\?\.origin/);

	for (const worker of [
		"packages/actioneditor-editor/services/browser-nudenet/nudenet.worker.ts",
		"packages/actioneditor-editor/services/browser-text-embed/text-embed.worker.ts",
		"packages/actioneditor-editor/services/browser-vision-index/index.worker.ts",
	]) {
		assert.match(
			read(worker),
			/configureOrtAsyncify\(mod,\s*self\.location\.origin\)/,
			`${worker} has no base URL of its own, so it must pin ORT's wasm to the origin`,
		);
	}

	// The wasm has to be the pair the *installed* JS was built against: ORT's JS
	// calls into wasm exports by name, and a stale copy fails session init with
	// something as opaque as `A.getValue is not a function`.
	for (const file of [
		"ort-wasm-simd-threaded.asyncify.mjs",
		"ort-wasm-simd-threaded.asyncify.wasm",
	]) {
		const vendored = readFileSync(
			resolve(repoRoot, "public/lib/ort-asyncify", file),
		);
		const installed = readFileSync(
			resolve(repoRoot, "node_modules/onnxruntime-web/dist", file),
		);
		assert.ok(
			vendored.equals(installed),
			`public/lib/ort-asyncify/${file} is not the copy onnxruntime-web@${
				JSON.parse(read("node_modules/onnxruntime-web/package.json")).version
			} ships — re-run scripts/sync-extension-assets.mjs`,
		);
	}
}

// ── The flattened pack is served where the loader looks ─────────────────────

{
	assert.ok(
		localModels.includes("browser-talking-portrait"),
		"the talking-portrait pack must be served from the baked tree",
	);
	assert.ok(
		fetchModels.includes("FLAT_PACKS"),
		"the bake must flatten packs the app fetches with flat filenames",
	);
	assert.ok(
		inventory.includes('"haixin/timeline-studio-onnx-models"'),
		"the talking-portrait repo must be the one flattened",
	);
	assert.ok(
		/_packs/.test(fetchModels) && /_packs/.test(localModels),
		"the bake and the route must agree on the flat directory",
	);

	// The route has to be installed on the context the jobs run in, not just in
	// prewarm — otherwise a real job still misses.
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.ok(
		pool.includes("installLocalModels(context)"),
		"every browser context needs the pack route, or real jobs still 404",
	);
	assert.ok(
		read("workers/ai-image-video/scripts/prewarm.mjs").includes("installLocalModels("),
		"prewarm must see the same routes as a real job",
	);

	// A HEAD must not carry a body: resolvePackKind probes with HEAD first.
	assert.ok(
		/HEAD/.test(localModels),
		"resolvePackKind probes with HEAD, which the route must answer without a body",
	);

	// Every file resolvePackKind probes for the timeline-studio pack must be
	// verified, or the build can pass with a pack that resolves to "none".
	for (const file of [
		"joyvasa-denoiser.onnx",
		"joyvasa-audio.onnx.part-aa",
		"liveportrait-appearance_feature_extractor.onnx",
	]) {
		assert.ok(
			modelPack.includes(file),
			`${file} drifted out of model-pack.ts — update the verifier list`,
		);
		assert.ok(
			inventory.includes(file),
			`resolvePackKind probes ${file}, so the verifier must check it`,
		);
	}
}

// ── The verifier asks the plan whether a pack was baked ──────────────────────

{
	// The in-tab image animation is a model-free camera move now, so it has no
	// pack: the loader's pack type names the portrait pack alone, and the route
	// serves nothing else.
	const modelBases = read(
		"packages/actioneditor-editor/services/browser-ai/model-bases.ts",
	);
	assert.match(
		modelBases,
		/export type BrowserAiPack = "browser-talking-portrait";/,
		"the portrait pack is the only flat pack a tab asks for",
	);
	assert.ok(
		!localModels.includes("browser-i2v"),
		"the I2V pack went with SD-Turbo; the route must not serve it",
	);

	// Whether a pack has to be on disk is a property of the build, not of the
	// pack: in a build that bakes it an empty pack means the flatten regressed,
	// and in a build that streams it the same pack legitimately isn't there. One
	// predicate has to decide both, or the verifier either fails a lean image or
	// waves through a broken flatten.
	assert.ok(
		/bakesPack\(group\.pack, tier\)/.test(verifyModels),
		"the verifier must ask the bake plan whether this build baked the pack, rather than hardcoding required/optional",
	);
	assert.ok(
		/this build bakes the pack, but/.test(verifyModels),
		"a pack the build claimed to bake must fail when it is missing, not be reported as streamed",
	);
	assert.ok(
		/would be incomplete without/.test(fetchModels),
		"a rename target missing from bigAllow must fail the bake, not ship a half pack",
	);
}

// ── A GPU group proves its GPU before it serves ──────────────────────────────

{
	const gate = read("workers/ai-image-video/src/gpu-gate.mjs");
	const rest = read("workers/ai-image-video/src/rest.mjs");
	const controller = read("workers/ai-image-video/src/controller.mjs");

	assert.ok(
		controller.includes("startGpuGate()"),
		"the gate has to run at boot, not on first request",
	);
	assert.ok(
		/gpuGateAllowsTraffic\(\)/.test(rest) && /readyz/.test(rest),
		"readiness is the lever: an unready instance is replaced instead of serving degraded renders",
	);
	assert.ok(
		gate.includes("runGpuSelfTest") &&
			gate.includes("../scripts/gpu-selftest.mjs"),
		"the gate must reuse the existing self-test rather than a second probe",
	);
	// Hardware by default: a GPU class that lands on SwiftShader is exactly the
	// case this exists to catch.
	assert.ok(
		/REQUIRE_GPU_HARDWARE !== "0"/.test(gate),
		"a GPU group must require a hardware adapter unless explicitly told otherwise",
	);
	// Pending must not pass. Taking work before the verdict is in serves the
	// silent-fallback case we are trying to stop.
	assert.ok(
		/status === "not-applicable" \|\| state\.status === "pass"/.test(gate),
		"a pending gate may never serve traffic",
	);
	// A failed gate serves only after the bounded window, and says so. Without the
	// bound, "replace me" is granted forever: every replacement re-downloads a
	// multi-GB image, fails the same test, and asks again. See
	// test/gpu-gate-degradation.test.ts for the behaviour.
	assert.ok(
		/degradedGraceElapsed\(\)/.test(gate) && /servingDegraded/.test(gate),
		"a failed gate degrades on a bounded timer instead of staying unready forever",
	);
	assert.ok(
		/servingDegraded/.test(rest),
		"/readyz must report the degradation, or a thrash becomes a silent fallback",
	);
	assert.ok(
		/MAX_ATTEMPTS\s*=\s*[2-9]/.test(gate),
		"adapter init races Chrome's GPU process; one attempt turns a cold node into a dead one",
	);
}

// ── Prewarm covers the generative models, and says when they are missing ─────

{
	const prewarm = read("workers/ai-image-video/scripts/prewarm.mjs");
	const bridge = read("app/(embeds)/worker/worker-bridge.ts");

	// The talking portrait is the one generative model box Chrome still loads.
	assert.match(
		prewarm,
		/for \(const task of \["talkingPortrait"\]\)/,
		"talkingPortrait is the expensive cold start, and the only one; prewarm must warm it and nothing that was removed",
	);
	assert.ok(
		!/"txt2img"|"img2img"|"i2v"/.test(prewarm),
		"prewarm must not ask for a model family that no longer exists",
	);
	// Warming through ai_load_model is what makes the report trustworthy: it is
	// the same path a real job takes, so "ready" means ready for that job.
	assert.ok(
		bridge.includes('getRelayHandler("ai_load_model")'),
		"generative warm must go through the same handler jobs use, not a parallel loader",
	);
	assert.ok(
		/ready === false/.test(prewarm) && /fallback path/.test(prewarm),
		"prewarm must report a deployment that would silently take the fallback render",
	);
}

// ── The build fails on an unreachable weight ─────────────────────────────────

{
	assert.ok(
		dockerfile.includes("scripts/verify-models.mjs"),
		"the image build must verify the bake; a download that succeeded proves nothing about reachability",
	);
	// Match the RUN invocations, not any mention: both names also appear in the COPY
	// that puts just these scripts above the weights layer, and comparing those
	// positions would pass no matter which order the steps actually run in.
	const fetchAt = dockerfile.indexOf("node scripts/fetch-models.mjs");
	const verifyAt = dockerfile.indexOf("node scripts/verify-models.mjs");
	assert.ok(
		fetchAt >= 0 && verifyAt > fetchAt,
		"verification has to run after the bake",
	);

	// bigAllow paths are checked against the repo tree, so an upstream rename
	// fails the build instead of being skipped in silence.
	assert.ok(
		/the repo layout changed, update bigAllow/.test(fetchModels),
		"a bigAllow path missing from the repo tree must fail the bake",
	);

	// The verifier resolves through the route's own mapping rather than
	// recomputing the path, so the two cannot disagree.
	assert.ok(
		verifyModels.includes("packFileExists") &&
			verifyModels.includes("../src/local-models.mjs"),
		"the verifier must resolve pack files the same way the route does",
	);
	assert.ok(
		/process\.exit\(1\)/.test(verifyModels),
		"the verifier must fail the build, not just log",
	);
}

// ── An opt-in bake has to be reachable from a build ──────────────────────────

{
	// fetch-models reads PREWARM_BROWSER_AI from the environment, and a docker
	// build has no environment except the one its ARGs declare. Without the ARG the
	// talking-portrait branch was dead code: the pack could not be baked by any
	// build, verify-models reported "not baked … skipping", and the image shipped
	// green with editor_generate_portrait resolving to "no pack installed".
	assert.ok(
		fetchModels.includes("PREWARM_BROWSER_AI"),
		"the bake must read the flag that selects the optional packs",
	);
	assert.ok(
		/ARG PREWARM_BROWSER_AI/.test(dockerfile),
		"PREWARM_BROWSER_AI must be a build ARG or no build can set it",
	);
	// Both steps need it: the bake to decide what to download, the verifier to
	// decide whether an empty pack is a failure.
	const forwarded = dockerfile.match(
		/PREWARM_BROWSER_AI="\$PREWARM_BROWSER_AI"/g,
	);
	assert.equal(
		forwarded?.length,
		2,
		"the bake and the verifier must both receive PREWARM_BROWSER_AI, or the ARG stops at the build",
	);
	// Escalation, not just plumbing: once a build asks for the pack, an empty pack
	// is a failed bake rather than a lean image. The flag therefore has to outrank
	// the tier — a `core` build that was explicitly told to include the portrait pack
	// must still be held to it, or the flag is back to doing nothing.
	const modelPlan = read("workers/ai-image-video/src/model-plan.mjs");
	assert.match(
		modelPlan,
		/browser-talking-portrait"\)\s*\{\s*return process\.env\.PREWARM_BROWSER_AI === "1"/,
		"PREWARM_BROWSER_AI must decide the portrait pack outright; a tier that overrules it makes the flag silently ineffective",
	);

	const workflow = read(".github/workflows/build-ai-image-video.yml");
	assert.ok(
		/build-args:/.test(workflow),
		"the ARGs keep their empty defaults unless the workflow passes them",
	);
	assert.ok(
		workflow.includes("PREWARM_BROWSER_AI="),
		"PREWARM_BROWSER_AI= must be passed as a build arg by the workflow that builds the image",
	);
	// The token is a BuildKit secret: a build arg stays readable in the pushed image's history.
	assert.ok(workflow.includes("hf_token=HF_TOKEN"), "HF_TOKEN must reach the build as the hf_token secret");
	assert.ok(!/^\s*HF_TOKEN=/m.test(workflow), "HF_TOKEN must not be a build arg");
	assert.ok(
		!/^ARG HF_TOKEN/m.test(read("workers/ai-image-video/Dockerfile")),
		"the Dockerfile reads the token from the mounted secret, not an ARG",
	);
}

// ── Nothing is baked that no node will open ──────────────────────────────────

{
	// Every baked byte is paid again on every node's image pull, and a Salad node
	// pulls ~6GB before it can serve anything — Salad's own guidance is 2 minutes
	// per GB, so weight nobody loads is measured in minutes of unavailability.
	//
	// chatterbox-tts.worker.js chooses its dtype from the device: q4f16 when the
	// WebGPU adapter exposes `shader-f16`, q4 otherwise. A serving Salad node
	// always has hardware WebGPU, because the GPU gate holds /readyz at 503 until
	// the self-test passes, so q4 was 0.35GB that nothing opened. Leaving it out
	// is safe rather than merely smaller: Chatterbox is baked in the Hugging Face
	// layout, which hf-cache.mjs backs with a mirror and a live fallback, so a
	// node that does take the q4 path fetches it on demand.
	assert.match(
		inventory,
		/"onnx\/language_model_q4f16\.onnx_data"/,
		"the webgpu voice-clone weights are what a GPU node actually loads",
	);
	// Out of the bake, but not out of existence. q4 is image-mirror only
	// (MIRROR_EXTRAS). A file in neither the image nor the bucket falls through
	// to huggingface.co.
	const chatterboxBake = inventory.slice(
		0,
		inventory.indexOf("chatterbox-q4-fallback"),
	);
	assert.ok(
		chatterboxBake.includes("language_model_q4f16.onnx_data"),
		"q4f16 belongs on the image-stream Chatterbox row",
	);
	assert.ok(
		!/"onnx\/language_model_q4\.onnx(_data)?"/.test(chatterboxBake),
		"the wasm-only q4 pair must not come back into the bake — no serving node loads it",
	);
	assert.match(
		inventory.slice(inventory.indexOf("chatterbox-q4-fallback")),
		/"onnx\/language_model_q4\.onnx_data"/,
		"and it must be mirrored, since a file in neither the image nor the bucket falls through to huggingface.co",
	);
	assert.ok(
		fetchModels.includes("mirrorExtraModels"),
		"the bake must walk MIRROR_EXTRAS from the inventory",
	);
	// The dtype map this depends on. If it stops keying off the device, the argument
	// above stops holding and the bake has to be reconsidered.
	const chatterboxWorker = read("public/cfs-web/chatterbox-tts.worker.js");
	assert.match(
		chatterboxWorker,
		/webgpu:\s*\{[^}]*language_model:\s*"q4f16"/,
		"webgpu still selects q4f16",
	);
}

// ── The bake has to fit on the runner that builds it ────────────────────────

{
	// The 2026-08-08 build failed with "No space left on device" 11 minutes in, with
	// every step before it green. ~10GB of weights, plus buildx's exported layers,
	// against the 14GB free that a private repo's runner actually reported. Each of
	// these is part of staying under that, and each is easy to undo without noticing.
	const workflow = read(".github/workflows/build-ai-image-video.yml");

	assert.ok(
		/rm -rf/.test(workflow) && /hostedtoolcache/.test(workflow),
		"the runner's preinstalled toolchains have to go, or the bake runs out of disk",
	);
	// The Actions cache is 10GB per repository and the weights layer alone is ~7GB,
	// so exporting the image into it can only evict the previous export. The rerun
	// that proved the disk fix still spent 7m54s of its 27 minutes writing one 580s
	// layer to that cache, after the manifest had already been pushed.
	assert.ok(
		!/cache-to:\s*type=gha/.test(workflow),
		"exporting an image this size to the Actions cache is pure cost — it never fits, so it is never reused",
	);
	assert.ok(
		/cache-to:\s*type=inline/.test(workflow),
		"inline cache rides along in the image already being pushed, so it costs no extra transfer",
	);
	assert.ok(
		/cache-from:[\s\S]{0,160}type=registry,ref=/.test(workflow),
		"and the previously pushed image is what a rebuild reads its cache from",
	);
	// Hard links, not copies: the flat pack is a second name for bytes already
	// downloaded, and copying them cost 3.5GB of image, of build disk, and of cold
	// pull time on every Salad node.
	assert.ok(
		/await link\(source, dest\)/.test(fetchModels),
		"the flatten must hard-link the pack file rather than duplicate the weight",
	);
	assert.ok(
		/await copyFile\(source, dest\)/.test(fetchModels),
		"a filesystem that refuses the link must still produce the pack",
	);
	// The link only survives while both names are written in one layer.
	const bakeRun = /RUN[^\n]*(?:\\\n[^\n]*)*scripts\/fetch-models\.mjs/.exec(
		dockerfile,
	);
	assert.ok(
		bakeRun,
		"the download and the flatten must stay in the single RUN that fetch-models performs, or overlayfs copies the link up",
	);

	// Nothing broad may be copied above the weights. Docker rebuilds a layer when
	// any input above it changes, and this one costs ~7GB of download and ~18
	// minutes of the ~19-minute build. With `COPY src ./src` above the bake, editing
	// the worker's request handler — or soak-test.mjs, which the bake never opens —
	// threw away every weight and fetched them again, which is why a one-line worker
	// fix took as long as a cold build.
	// Comments stripped first: the ones around these lines explain the ordering by
	// naming the directives, and a plain search would find the prose instead.
	const directives = dockerfile.replace(/^\s*#.*$/gm, "");
	const bakeAt = directives.indexOf("node scripts/fetch-models.mjs");
	for (const broad of ["COPY src ./src", "COPY scripts ./scripts"]) {
		const at = directives.indexOf(broad);
		assert.ok(
			at > bakeAt,
			`${broad} has to come after the bake, or every worker code change re-downloads all the weights`,
		);
	}
}

// ── An unbaked flat pack must still be reachable ─────────────────────────────

{
	// Leaving the 0.95GB portrait pack out of the image is only a smaller image if
	// the runtime can still get it. These URLs have no other source — the app's own
	// origin does not host the weights — so without a fallback an unbaked pack means
	// `resolvePackKind` probes, misses, and reports "no model pack installed".
	const mirror = read("workers/ai-image-video/src/model-mirror.mjs");
	const hfCache = read("workers/ai-image-video/src/hf-cache.mjs");
	const mirrorScript = read("workers/ai-image-video/scripts/mirror-models.mjs");

	// One mirror implementation, used by both interceptors. Two copies would drift
	// on exactly the details that matter: the auth header and the self-healing write.
	for (const [name, source] of [
		["hf-cache.mjs", hfCache],
		["local-models.mjs", localModels],
	] as const) {
		assert.match(
			source,
			/from "\.\/model-mirror\.mjs"/,
			`${name} must take its mirror from the shared module`,
		);
	}
	assert.ok(
		!/process\.env\.HF_MIRROR_BASE/.test(hfCache) &&
			!/process\.env\.HF_MIRROR_BASE/.test(localModels),
		"only model-mirror.mjs resolves the mirror base, or the two interceptors can disagree about where it is",
	);
	assert.match(
		hfCache,
		/LARGE_FILE_BYTES|path: local|status: 307/,
		"hf-cache must stream or redirect multi-GB ONNX instead of readFile+body fulfill",
	);

	// The manifest is the whole mechanism: flattening is lossy, so a flat filename
	// cannot be turned back into a repo path without it.
	assert.match(
		localModels,
		/hfPathForPackFile/,
		"local-models must translate a flat pack file back to its Hugging Face path",
	);
	assert.match(
		localModels,
		/fetchFromMirror|cacheToDisk/,
		"a pack miss must try the mirror and cache what it gets",
	);

	// Written unconditionally. A pack this build skipped is precisely the pack whose
	// fallback has to work, so gating the manifest on the bake would leave it empty
	// in the only case it is needed.
	const manifestCall = fetchModels.indexOf("await writePackManifest()");
	assert.ok(manifestCall > 0, "the bake must write _packs/manifest.json");
	const prewarmGate = fetchModels.indexOf('PREWARM_BROWSER_AI === "1"');
	assert.ok(
		prewarmGate < 0 || manifestCall > prewarmGate,
		"the manifest write must not sit inside the PREWARM_BROWSER_AI branch",
	);

	// Every flat pack needs its own pinned revision, because the manifest is built
	// for packs this build did not download and so cannot inherit one from the
	// MODELS entry that would have carried it.
	const packNames = [...inventory.matchAll(/pack: "([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(
		packNames,
		["browser-talking-portrait"],
		"FLAT_PACKS must stay in the inventory, and the portrait pack is the only one",
	);
	for (const pack of packNames) {
		const block = inventory.slice(inventory.indexOf(`pack: "${pack}"`) - 400);
		assert.match(
			block,
			/revision: "/,
			`every FLAT_PACKS entry needs an explicit revision (${pack})`,
		);
	}
	// And the flatten has to match on it, or a repo baked at two revisions flattens
	// the wrong one into the pack.
	assert.match(
		fetchModels,
		/e\.repo === model\.repo && e\.revision === model\.revision/,
		"the flatten must match a pack on repo and revision together",
	);

	// LOCAL_PACKS is what the route will serve; the manifest is keyed by the same
	// names, so a pack in one and not the other is unreachable either way.
	const localPacks = /export const LOCAL_PACKS = \[([^\]]+)\]/.exec(
		localModels,
	);
	assert.ok(localPacks, "LOCAL_PACKS must stay a literal");
	for (const pack of packNames) {
		assert.ok(
			localPacks![1].includes(`"${pack}"`),
			`${pack} is flattened by the bake but not served by local-models`,
		);
	}

	// Flattening by basename is only safe while basenames are unique — SD-Turbo was
	// the counterexample while it was baked, four components all named model.onnx.
	assert.match(
		fetchModels,
		/colliding flat names/,
		"the pack map must refuse duplicate basenames rather than write one weight over another",
	);

	// _packs holds hard links to files the walk already uploads in the Hugging Face
	// layout, so mirroring it stores those bytes twice — on purpose. Only the worker
	// can read either layout, via the manifest; the browser asks for literal flat
	// filenames and the app hosts no weights, which is why both generative tracks
	// only ever worked inside the worker. See test/browser-model-base.test.ts.
	assert.ok(
		!/entry\.name === "_packs"/.test(mirrorScript),
		"the flat packs must be mirrored — skipping them is what left browser users with no source for the weights",
	);
	assert.match(
		mirror,
		/x-model-proxy-token/,
		"the shared secret the app's model-proxy may require must still be sent",
	);

	// The verify step runs between the bake and `COPY src ./src`, so it can only
	// import files copied above the bake. Adding model-mirror.mjs as an import of
	// local-models.mjs broke the build exactly this way — ERR_MODULE_NOT_FOUND after
	// a 12-minute bake — so walk the imports rather than trusting a hardcoded list.
	//
	// Walked from the two scripts, not just from local-models.mjs: they are what the
	// build actually runs, and an import added directly to one of them (model-plan.mjs
	// is exactly that) would be invisible to a walk that only followed the route's
	// imports.
	const directives = dockerfile.replace(/^\s*#.*$/gm, "");
	const bakeIndex = directives.indexOf("node scripts/fetch-models.mjs");
	const above = directives.slice(0, bakeIndex);
	const seen = new Set<string>();
	const queue = [
		"workers/ai-image-video/scripts/fetch-models.mjs",
		"workers/ai-image-video/scripts/verify-models.mjs",
		"workers/ai-image-video/src/local-models.mjs",
	];
	while (queue.length > 0) {
		const current = queue.pop()!;
		if (seen.has(current)) continue;
		seen.add(current);
		const source = read(current);
		for (const m of source.matchAll(/from "(\.\.?\/[^"]+)"/g)) {
			const file = m[1].replace(/^\.\.?\//, "").replace(/^src\//, "");
			assert.ok(
				above.includes(`src/${file}`),
				`src/${file} is imported by ${current} but not copied above the bake — verify-models.mjs would fail to resolve it`,
			);
			queue.push(`workers/ai-image-video/src/${file}`);
		}
	}
	assert.ok(seen.size > 3, "the walk must actually follow at least one import");
}

// ── A lean image is the default, and the mirror carries what it omits ────────

{
	// The group spent 2026-08-09 17:07→18:36 with two instances in `creating` and
	// none `running`: at Salad's ~2 minutes per GB a 6.2GB image is a ~12-minute
	// pull, and a node that has not finished pulling is a node that gets reallocated,
	// so it never finished. The image being small is not a nicety, it is what makes
	// the group able to boot at all.
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");

	assert.match(
		plan,
		/process\.env\.MODEL_BAKE \|\| "core"/,
		"the default tier must be the lean one; a default of `all` restores the pull that could not finish",
	);

	// The heavy repos are the whole point. Each is >0.9GB and used by one feature, so
	// letting one back into the core tier puts gigabytes back into every allocation.
	for (const heavy of [
		"bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF",
		"onnx-community/chatterbox-ONNX",
		"haixin/timeline-studio-onnx-models",
		"onnx-community/whisper-medium.en_timestamped",
	]) {
		assert.ok(
			!CORE_REPOS.has(heavy),
			`${heavy} is >0.9GB for one feature — carrying it in every image pull is what stopped the group booting`,
		);
	}
	// And the hot ones must be there: streaming Kokoro would put a download in front
	// of the first line of speech in nearly every job.
	for (const hot of [
		"onnx-community/Kokoro-82M-v1.0-ONNX",
		"Xenova/whisper-tiny.en",
	]) {
		assert.ok(
			CORE_REPOS.has(hot),
			`${hot} is opened by nearly every job and is small; it belongs in the image`,
		);
	}

	assert.ok(
		fetchModels.includes("imageBakeModels") && fetchModels.includes("stack-plan.mjs"),
		"the bake must consume the one inventory, not a second copy of the table",
	);
	assert.ok(
		verifyModels.includes("requiredHfGroups") && verifyModels.includes("stack-plan.mjs"),
		"the verifier must consume the one inventory, not a second copy of the table",
	);

	// The bucket must keep carrying everything even as the image gets leaner. These
	// two settings move in opposite directions, and a lean mirror would leave the
	// streamed weights pointing at huggingface.co.
	const mirrorWorkflow = read(".github/workflows/mirror-models.yml");
	assert.match(
		mirrorWorkflow,
		/MODEL_BAKE: "all"/,
		"the mirror workflow must fetch every tier, or a lean image streams from a bucket that lacks the file",
	);

	// The verifier's mirror check is what turns "the runtime will stream it" from a
	// claim into a build-time fact, and the build has to pass it a base to check.
	assert.ok(
		verifyModels.includes("mirrorHas"),
		"the verifier must probe the mirror for weights this tier does not bake",
	);
	assert.match(
		verifyModels,
		/no mirror serves/,
		"a streamed weight the mirror lacks must fail the build",
	);
	const buildWorkflow = read(".github/workflows/build-ai-image-video.yml");
	for (const arg of ["MODEL_BAKE=", "HF_MIRROR_BASE="]) {
		assert.ok(
			buildWorkflow.includes(arg),
			`${arg} must be passed as a build arg, or the Dockerfile keeps its default and the check is skipped`,
		);
	}
	assert.match(
		dockerfile,
		/ARG MODEL_BAKE/,
		"MODEL_BAKE must be a build ARG or no build can select a tier",
	);
	assert.equal(
		dockerfile.match(/MODEL_BAKE="\$MODEL_BAKE"/g)?.length,
		2,
		"the bake and the verifier must both receive MODEL_BAKE, or they disagree about what is in the image",
	);
}

// ── A pushed image that nothing deploys is not a deploy ──────────────────────

{
	// The group ran `sha-d56baaf` while main was two commits further on, because
	// pinning a tag means someone has to edit the group by hand after every build.
	// That gap is why "I pushed and deployed" and "the fix is live" kept coming apart.
	const buildWorkflow = read(".github/workflows/build-ai-image-video.yml");

	assert.doesNotMatch(
		buildWorkflow,
		/deploy-salad\.mjs/,
		"this workflow is Clore-only; Salad deploy must not run from the bake",
	);
	assert.doesNotMatch(
		buildWorkflow,
		/SALAD_AUTO_DEPLOY/,
		"Salad auto-deploy flags must not sneak back into the Clore bake",
	);
	assert.match(
		buildWorkflow,
		/name: Build AI Image Video Worker/,
		"push and dispatch both bake the Clore image, not a Salad :latest",
	);

	assert.match(
		buildWorkflow,
		/provenance:\s*false/,
		"attestation manifests on a private image have made registry pulls flaky; publish a single linux/amd64 image",
	);

	assert.ok(
		!/GHCR_PULL_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/.test(buildWorkflow),
		"GITHUB_TOKEN is revoked when the run ends; never use it as a pull credential",
	);

	const deploy = read("workers/ai-image-video/scripts/deploy-salad.mjs");
	assert.match(
		deploy,
		/application\/merge-patch\+json/,
		"Salad's container-group update is a merge-patch; a plain JSON content type is rejected",
	);
	// Steady state is Low with multi-replica. Salad nests priority under
	// `container` on write while returning it at the top level on read, so a
	// patch that looks right by symmetry is silently ignored.
	const patch = /const container = \{([^}]*)\}/.exec(deploy);
	assert.ok(patch, "the deploy must build its patch body explicitly");
	assert.match(patch![1], /priority: "low"/);
	assert.match(deploy, /replicas = 2/);
	// Without layer caching Salad keeps pulled layers briefly, so every
	// reallocation re-downloads the whole image from the registry.
	assert.match(
		patch![1],
		/image_caching: true/,
		"caching off is a full re-download on every failover",
	);
	// Credentials are optional (package is public) but when a token is provided
	// they still ride under container.registry_authentication.basic.
	assert.match(
		deploy,
		/registry_authentication = \{ basic: \{ username, password \} \}/,
		"optional pull credentials still nest under container.registry_authentication.basic",
	);
	// The actual mechanism behind three commits' worth of "deployed" builds that
	// changed nothing: patching a group mid-deploy returns 200 with the image field
	// silently dropped. Waiting on pending_change is what makes the patch land.
	assert.match(
		deploy,
		/pending_change/,
		"a patch sent while a deploy is in flight is accepted and discarded; wait for the group to be quiet",
	);
	// And a read-back regardless, because a dropped field is indistinguishable from
	// success in the response body.
	assert.match(
		deploy,
		/applied\.container\?\.image === IMAGE_REF/,
		"the deploy must read the image back; a 200 from Salad does not mean the field applied",
	);
	// An update to a stopped group leaves it stopped when autostart is off, which
	// would ship the image and still serve nothing.
	assert.match(
		deploy,
		/\$\{base\(\)\}\/start/,
		"a stopped group has to be started, or the new image is never pulled",
	);
}

console.log("salad-model-bake: all assertions passed");
