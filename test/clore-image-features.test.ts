/**
 * Clore images bake Comfy. Livestream and llama-server stay off. No image mines.
 * The worker workflow is Clore-only.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("Clore images use an OS the restart entrypoint accepts", () => {
	assert.match(read("workers/ai-image-video/Dockerfile"), /^FROM ubuntu:24\.04$/m);
	assert.match(
		read("workers/transcribe/Dockerfile"),
		/^FROM nvidia\/cuda:11\.8\.0-cudnn8-runtime-ubuntu22\.04$/m,
	);
	for (const path of ["workers/browser-editor/Dockerfile"]) {
		assert.match(read(path), /^FROM mcr\.microsoft\.com\/playwright:v1\.61\.1-noble$/m);
		assert.match(read(path), /clore-onstart\.sh/);
	}
	assert.match(read("workers/ai-image-video/Dockerfile"), /clore-onstart\.sh/);
	assert.match(read("workers/transcribe/Dockerfile"), /\/root\/onstart\.sh/);
	assert.match(read("workers/ai-image-video/scripts/clore-onstart.sh"), /exec node src\/boot\.mjs/);
	const onstart = read("workers/ai-image-video/scripts/clore-onstart.sh");
	assert.match(onstart, /\[ "\$comm" = node \]/);
	assert.doesNotMatch(onstart, /pgrep -f/);
	assert.match(onstart, /WORKER_NO_CHROME/);
	assert.match(onstart, /stage-nvidia-gl\.sh/);
	const stage = read("workers/ai-image-video/scripts/stage-nvidia-gl.sh");
	const curlAt = stage.indexOf("curl ");
	const haveAt = stage.indexOf("have_glx");
	assert.ok(haveAt >= 0 && curlAt > haveAt);
	assert.match(stage, /--extract-only/);
	assert.match(stage, /\/dev\/dri is absent/);
	assert.match(stage, /10_nvidia\.json/);
	assert.match(stage, /mknod/);
	assert.match(read("workers/ai-image-video/src/gpu-gate.mjs"), /ensureNvidiaGlUserspace/);
	assert.match(read("workers/ai-image-video/src/nvidia-gl-install.mjs"), /libGLX-missing/);
	assert.doesNotMatch(read("lib/fleet/rent.ts"), /src\/boot\.mjs/);
});

test("worker workflow always bakes Clore (comfy+rig, no stream, no llm) and never Salad", () => {
	const wf = read(".github/workflows/build-ai-image-video.yml");
	assert.match(wf, /name: Build AI Image Video Worker/);
	assert.match(wf, /Resolve Clore image flags/);
	assert.match(wf, /echo "include_comfy=1"/);
	assert.match(wf, /echo "include_stream=0"/);
	assert.match(
		read("workers/ai-image-video/src/gpu-mode-state.mjs"),
		/WORKER_NO_CHROME/,
	);
	assert.match(read("workers/ai-image-video/Dockerfile"), /WORKER_NO_CHROME=1/);
	assert.match(read("workers/ai-image-video/Dockerfile"), /WORKER_NO_LIVESTREAM=1/);
	assert.match(
		read("workers/ai-image-video/src/stream-runtime.mjs"),
		/this image does not run livestream/,
	);
	assert.match(wf, /echo "include_llm=0"/);
	assert.match(wf, /echo "install_comfy_rig=1"/);
	assert.match(wf, /images: ghcr\.io\/\$\{\{ github\.repository_owner \}\}\/action-editor-ai-image-video/);
	assert.match(wf, /type=raw,value=ai-image-video/);
	assert.match(wf, /type=sha,prefix=ai-image-video-sha-/);
	assert.doesNotMatch(wf, /type=raw,value=clore\b/);
	assert.doesNotMatch(wf, /prefix=clore-sha-/);
	assert.match(wf, /Resolve Clore image pin/);
	assert.match(wf, /tag=ai-image-video-sha-\$\{SHORT\}/);
	assert.match(wf, /WORKER_IMAGE_TAG=\$\{\{ steps\.pin\.outputs\.tag \}\}/);
	assert.match(wf, /Publish Clore image pin/);
	// The app reads the family pin; the old name keeps a pre-rename deploy on the floating tag.
	assert.match(wf, /for NAME in ai-image-video-image\.json clore-image\.json/);
	assert.match(wf, /\.github\/workflows\/build-ai-image-video\.yml/);
	assert.doesNotMatch(wf, /build-salad-worker/);
	assert.doesNotMatch(wf, /workers\/ai-image-video\/salad-container-group\.json/);
	assert.doesNotMatch(wf, /deploy-salad\.mjs/);
	assert.doesNotMatch(wf, /SALAD_AUTO_DEPLOY/);
	assert.doesNotMatch(wf, /include_comfy:/);
	assert.doesNotMatch(wf, /type=raw,value=latest/);
	assert.doesNotMatch(wf, /:latest/);
	assert.match(wf, /INCLUDE_COMFY=\$\{\{ steps\.flags\.outputs\.include_comfy \}\}/);
	assert.match(wf, /INCLUDE_STREAM=\$\{\{ steps\.flags\.outputs\.include_stream \}\}/);
	assert.match(wf, /INCLUDE_LLM=\$\{\{ steps\.flags\.outputs\.include_llm \}\}/);
	assert.match(wf, /INSTALL_COMFY_RIG=\$\{\{ steps\.flags\.outputs\.install_comfy_rig \}\}/);
	assert.match(wf, /\/mnt\/build-swap/);
	assert.match(wf, /\/mnt\/docker-data/);
	assert.match(wf, /max-parallelism = 1/);
	assert.match(wf, /BAKE=none/);
});

test("Comfy install requires Chatterbox and honors INSTALL_COMFY_RIG", () => {
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	assert.match(install, /chatterbox-tts/);
	assert.doesNotMatch(install, /chatterbox-tts skipped/);
	assert.match(install, /INSTALL_COMFY_RIG/);
	assert.match(install, /apt_with_retry/);
	assert.match(install, /apt lock\/race/);
	assert.match(install, /blender-4\.2\.9-linux-x64/);
});

test("SageAttention is pinned to the Triton v1 and stays opt-in per box", async () => {
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	// v2 compiles CUDA extensions; this image has no nvcc, and sm_86 dispatches
	// to the Triton kernel anyway, so the pin is the point.
	assert.match(install, /sageattention==1\.0\.6/);
	assert.match(install, /--no-deps/);
	assert.match(
		install,
		/sageattention failed/,
		"a failed sageattention install must not fail the whole Comfy install",
	);

	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /WORKER_WAN_ATTENTION/);
	// Built as a kwargs dict since the draft LoRA made `lora` a conditional
	// argument, so the loader is no longer one flat call.
	assert.match(nodes, /"attention_mode": _wan_attention\(\)/);
	assert.doesNotMatch(
		nodes,
		/attention_mode="sdpa"/,
		"the mode must stay env-driven so the A/B is a Comfy restart, not a re-rent",
	);
	assert.match(
		nodes,
		/importlib\.util\.find_spec\(package\)/,
		"an opted-in box without the package must fall back to sdpa, not fail every Wan load",
	);

	const { buildCreateOrderEnv, parseFleetEnv } = await import("../lib/fleet/env");
	const order = (raw: Record<string, string>) =>
		buildCreateOrderEnv({
			instanceId: "clore-1",
			controlToken: "t",
			vramGb: 24,
			cfg: parseFleetEnv({ WORKER_APP_BASE_URL: "https://app.example", ...raw }),
		});
	assert.equal(order({}).WORKER_WAN_ATTENTION, undefined);
	assert.equal(
		order({ WORKER_WAN_ATTENTION: "sageattn" }).WORKER_WAN_ATTENTION,
		"sageattn",
	);
	assert.equal(
		order({ WORKER_WAN_ATTENTION: "sagaettn" }).WORKER_WAN_ATTENTION,
		undefined,
		"a typo must not be baked into the order env for the life of the rental",
	);

	// The order env is fixed at rent time, so without a live override the A/B
	// costs a second box.
	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /COMFY_ENV_OVERRIDABLE/);
	assert.match(runtime, /\.\.\.readComfyEnvOverrides\(\)/);
	const overridable = runtime.slice(
		runtime.indexOf("COMFY_ENV_OVERRIDABLE = new Set("),
		runtime.indexOf("COMFY_ENV_FILE ="),
	);
	assert.match(overridable, /"WORKER_WAN_ATTENTION"/);
	assert.doesNotMatch(
		overridable,
		/PATH|LD_|PYTHON|TOKEN|KEY/,
		"the override file is control-plane writable; keep it off anything that can redirect execution",
	);

	const rest = read("workers/ai-image-video/src/rest.mjs");
	const endpoint = rest.slice(
		rest.indexOf("const comfyEnvHandler ="),
		rest.indexOf('"/control/capability-probe"'),
	);
	assert.ok(endpoint, "comfy-env endpoint is missing");
	assert.match(endpoint, /comfyBusy\(\)/, "must not yank Comfy out from under a job");
	assert.match(endpoint, /stopComfy\(\)/, "a stored value nothing restarts is a no-op");
	assert.match(
		endpoint,
		/app\.get\("\/control\/comfy-env", requireControl, comfyEnvHandler\)/,
	);
	assert.match(
		endpoint,
		/app\.post\("\/control\/comfy-env", requireControl, comfyEnvHandler\)/,
	);
	// express.json() turns an absent body into {}; reading the current value must
	// not be a write that bounces Comfy.
	assert.match(endpoint, /Object\.keys\(patch\)\.length === 0/);
	const restartAt = endpoint.indexOf("stopComfy()");
	assert.ok(
		endpoint.indexOf("Object.keys(patch).length === 0") < restartAt,
		"the empty-patch read has to return before anything stops Comfy",
	);

	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(
		jobs,
		/attention: activeWanAttention\(\)/,
		"the result has to report the mode Comfy actually started with, not the order env",
	);
});

test("the dep repair installs exactly what install-comfy.sh does", async () => {
	// install-comfy.sh runs once at first boot, so a box rented before a package
	// was added to it never gets that package. Both of these fail soft — visemes
	// fall back to energy, attention falls back to sdpa — so the box looks
	// healthy while producing worse output, and an A/B on it measures nothing.
	const { DEP_GROUPS } = await import("../workers/ai-image-video/src/comfy-deps-repair.mjs");
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	const every = Object.values(
		DEP_GROUPS as Record<string, { packages: string[]; pipArgs: string[] }>,
	).flatMap((g) => g.packages);
	assert.ok(every.length > 0);
	for (const pkg of every) {
		assert.ok(
			install.includes(pkg),
			`${pkg} is repaired on live boxes but absent from install-comfy.sh, so a fresh box would not get it`,
		);
	}
	// The reverse: a package added to the script later has to be added here too,
	// or long-lived boxes silently keep drifting from new ones.
	for (const pkg of ["faster-whisper", "g2p_en", "sageattention==1.0.6"]) {
		assert.ok(
			every.includes(pkg),
			`${pkg} is in install-comfy.sh but not repairable, so boxes rented before it keep falling back`,
		);
	}

	const repair = read("workers/ai-image-video/src/comfy-deps-repair.mjs");
	assert.match(repair, /--break-system-packages/);
	assert.match(
		repair,
		/"--no-deps"/,
		"sageattention must not pull its own torch over the pinned trio",
	);
	const repairCode = repair
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");
	assert.doesNotMatch(
		repairCode,
		/torch==|torchvision==|clone_node|install-comfy/,
		"this is the narrow repair; re-pinning torch is what /control/comfy-install is for",
	);

	const rest = read("workers/ai-image-video/src/rest.mjs");
	const deps = rest.slice(rest.indexOf('"/control/comfy-deps"'));
	assert.match(deps, /requireControl/);
	assert.match(deps, /comfyBusy\(\)/, "must not pip-install under a running job");
});

test("the 3090 image translates with the app's browser models, not Argos", () => {
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	const dockerfile = read("workers/ai-image-video/Dockerfile");
	const translate = read("workers/ai-image-video/scripts/install-translate.sh");
	const synth = read("workers/ai-image-video/scripts/tts-synth.py");
	// Argos is no longer installed on a box; the image bakes opus-mt and M2M100 through transformers.js.
	assert.doesNotMatch(install, /bash "\$HERE\/install-argos\.sh"/);
	assert.match(dockerfile, /ENV EC_TRANSFORMERS_DIR=\/opt\/translate-js \\\n\tEC_TRANSLATE_MODELS=\/opt\/translate-models \\\n\tEC_TRANSLATE_OFFLINE=1/);
	assert.match(dockerfile, /COPY src\/translate-local\.mjs src\/translate-plan\.mjs \.\/src\/\nRUN bash scripts\/install-translate\.sh/);
	assert.match(translate, /npm install --omit=dev --no-audit --no-fund "@huggingface\/transformers@\$\{VERSION\}"/);
	assert.match(translate, /node "\$HERE\/fetch-translate-models\.mjs"/);
	// Kokoro speaks the voice's language: the script goes through the Node translator first.
	assert.match(synth, /translate_for_kokoro/);
	assert.match(synth, /cli = os\.path\.join\(os\.path\.dirname\(here\), "src", "translate-cli\.mjs"\)/);
	assert.match(synth, /if node and os\.path\.isfile\(cli\):\n\t\tcommand = \[node, cli\]\n\telif os\.path\.isfile\(script\):/);
});

test("Clore image does not bake Torch; the box runs install-comfy on boot", () => {
	const df = read("workers/ai-image-video/Dockerfile");
	const directives = df.replace(/^\s*#.*$/gm, "");
	assert.doesNotMatch(directives, /RUN[^\n]*install-comfy\.sh/);
	assert.match(df, /comfy-install\.mjs|Do NOT run install-comfy/);
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	assert.match(install, /comfy-install\.ok/);
	assert.match(install, /removing incomplete clone/);
	assert.match(install, /removing incomplete ComfyUI tree/);
	const boot = read("workers/ai-image-video/src/comfy-install.mjs");
	assert.match(boot, /INSTALL_COMFY_ON_BOOT|FLEET_ENABLE_COMFY/);
	assert.match(boot, /COMFY_FETCH_WEIGHTS/);
	assert.match(boot, /INSTALL_ATTEMPTS/);
	assert.match(boot, /retryComfyInstall/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /startComfyInstall\(\)\.then\(\(\) => \{/);
	assert.match(controller, /startComfyPrefetch\(\)/);
	assert.match(controller, /WORKER_PREFETCH_QWEN38 === "0"/);
	assert.match(controller, /queueBootExtras\(\);/);
	assert.match(controller, /requestPrefetch\("nsfw-384"\)/);
	assert.doesNotMatch(controller, /requestPrefetch\("qwen38-27b"\)/);
	assert.match(controller, /requestPrefetch\("qwen3vl-8b"\)/);
	assert.match(controller, /until first-boot Comfy install finishes/);
	assert.match(controller, /comfyHeal/);
	assert.match(controller, /comfyReady/);
});

test("Dockerfile bakes mediaMTX on INCLUDE_STREAM", () => {
	const df = read("workers/ai-image-video/Dockerfile");
	assert.match(df, /ARG INCLUDE_STREAM/);
	assert.match(df, /bash scripts\/install-stream\.sh/);
	assert.match(df, /bash scripts\/install-upscale\.sh/);
	assert.match(df, /bash scripts\/install-llm\.sh/);
	const directives = df.replace(/^\s*#.*$/gm, "");
	assert.ok(
		directives.indexOf("bash scripts/install-stream.sh") <
			directives.indexOf("COPY src ./src"),
		"stream bake must sit above COPY src so livestream JS edits do not rebuild mediaMTX",
	);
	assert.match(df, /ARG WORKER_IMAGE_TAG/);
	assert.ok(
		df.indexOf("COPY src ./src") < df.indexOf("ARG WORKER_IMAGE_TAG"),
		"WORKER_IMAGE_TAG must sit below COPY src so a new sha does not rebuild weights",
	);
	const install = read("workers/ai-image-video/scripts/install-stream.sh");
	assert.match(install, /mediamtx/);
	assert.match(install, /INCLUDE_STREAM!=1/);
});

test("mediaMTX yml is localhost-only and v1.12 fallback is an RTSP URL", () => {
	const yml = read("workers/ai-image-video/stream/mediamtx.yml");
	assert.match(yml, /rtmpAddress: 127\.0\.0\.1:1935/);
	assert.match(yml, /rtspAddress: 127\.0\.0\.1:8554/);
	assert.match(yml, /rtspTransports: \[tcp\]/);
	assert.match(yml, /fallback: rtsp:\/\/127\.0\.0\.1:8554\/slate/);
	assert.doesNotMatch(yml, /fallback: slate\s*$/m);
});

test("livestream is enabled by the image and reported by the binaries", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	const df = read("workers/ai-image-video/Dockerfile");
	assert.match(df, /LIVESTREAM_ENABLED=\$\{INCLUDE_STREAM\}/);
	const cfg = read("workers/ai-image-video/src/config.mjs");
	assert.match(cfg, /livestreamEnabled: bool\(process.env.LIVESTREAM_ENABLED, true\)/);
	assert.match(controller, /livestreamBinariesPresent\(\) \|\| config\.livestreamEnabled/);
	assert.match(controller, /livestream: livestreamBinariesPresent\(\) \? "1" : "0"/);
});

test("COPY src ships leftover-proven talking and mux fixes", () => {
	const df = read("workers/ai-image-video/Dockerfile");
	assert.match(df, /COPY src \.\/src/);
	assert.match(df, /COPY scripts \.\/scripts/);
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(jobs, /talkingInputNames/);
	assert.match(jobs, /mixSpeechWithBed\(speech/);
	assert.match(jobs, /muxVideoAudio/);
	assert.match(jobs, /SPEAKING_IDLE_PROMPT/);
	const ffmpeg = read("workers/ai-image-video/src/ffmpeg-media.mjs");
	assert.match(ffmpeg, /force_original_aspect_ratio=decrease/);
	assert.match(ffmpeg, /-stream_loop/);
	const faceBox = read("workers/ai-image-video/scripts/face-box.py");
	assert.match(faceBox, /box\["hit"\] = True/);
	assert.match(faceBox, /def pick_face/);
	// faster-whisper 1.2.1 cannot open a file path under PyAV 19, which left every
	// talking scene on the energy guess.
	assert.match(read("workers/ai-image-video/scripts/tts-visemes.py"), /model\.transcribe\(\n\t+_whisper_samples\(wav_path\)/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /getLivestreamMode\(\) !== "off"/);
	assert.match(controller, /isLlmPinned\(\)/);
	assert.match(controller, /switchToIdle\(pool\)/);
});

test("Comfy images bake the ambient bed pack after COPY src", () => {
	const df = read("workers/ai-image-video/Dockerfile");
	assert.match(df, /--bundle=ambient-beds/);
	const directives = df.replace(/^\s*#.*$/gm, "");
	assert.ok(
		directives.indexOf("COPY src ./src") <
			directives.indexOf("--bundle=ambient-beds"),
		"ambient beds must bake after COPY src so JS edits do not rebuild Torch",
	);
	const plan = read("workers/ai-image-video/src/stack-plan.mjs");
	assert.match(plan, /upload\.wikimedia\.org\/wikipedia\/commons/);
	assert.match(plan, /bundle: "ambient-beds"/);
	assert.match(plan, /Oceanwavescrushing\.ogg/);
	assert.match(plan, /\/opt\/ambient-beds\/waves\.ogg/);
});

test("capability probe reports livestream from mediaMTX on disk", () => {
	const probe = read("workers/ai-image-video/src/capability-probe.mjs");
	assert.match(probe, /livestreamBinariesPresent/);
	assert.match(probe, /"livestream"/);
	assert.match(probe, /\/opt\/mediamtx\/mediamtx/);
});

test("recycle force drops leftover Chrome with sticky activeJobs then idles", () => {
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(pool, /async closeIdle\(\{ force = false \} = \{\}\)/);
	assert.match(pool, /if \(!force && \(await this\._activeJobs\(e\)\) > 0\) continue/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /req\.body\?\.force === true/);
	assert.match(rest, /livestreamMode=live/);
	assert.match(rest, /switchToIdle\(pool\)/);
});

test("fleet console control: selftest, reload-pages, no mine switch", () => {
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /\/control\/selftest/);
	assert.doesNotMatch(rest, /\/control\/mine/);
	assert.match(rest, /\/control\/llm/);
	assert.match(rest, /\/control\/reload-pages/);
	assert.match(rest, /\/control\/stream\/rtmp/);
	assert.match(rest, /setStreamRtmp/);
	assert.match(rest, /assertSelftestCanStart/);
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(pool, /async reloadPages\(\{ force = false \} = \{\}\)/);
	assert.match(pool, /e\.page\.reload/);
	const selftest = read("workers/ai-image-video/src/selftest.mjs");
	assert.match(
		selftest,
		/SELFTEST_KINDS = \["txt2img", "image_edit", "i2v", "t2v"\]/,
	);
	assert.match(selftest, /wan-i2v-14b/);
	assert.match(selftest, /backend: "t2v"/);
	assert.match(selftest, /source: "selftest"/);
});

test("create_order always requests SSH+HTTP with a password and never ships a private key", () => {
	const clore = read("lib/fleet/providers/clore.ts");
	assert.match(clore, /CLORE_WORKER_PORTS/);
	assert.match(clore, /"22": "tcp"/);
	assert.match(clore, /"3000": "http"/);
	assert.match(clore, /autossh_entrypoint: true/);
	assert.match(clore, /renting_server/);
	assert.match(clore, /on-demand/);
	assert.match(clore, /parseCloreSshPublicKey/);
	assert.match(clore, /PRIVATE KEY/);
	// A key alone left dashboard rentals and boxes without CLORE_SSH_PUBLIC_KEY unreachable.
	assert.match(clore, /payload\.ssh_password = sshPassword/);
	assert.match(clore, /throw new Error\([^)]*ssh_password/);
	assert.doesNotMatch(clore, /rent_hours/);
	const rent = read("lib/fleet/rent.ts");
	assert.match(rent, /sshKey: cfg\.sshPublicKey/);
	assert.match(rent, /sshPassword,\n/);
	assert.match(rent, /ssh_password: sshPassword/);
	assert.match(rent, /image_family: family/);
	assert.match(rent, /orderSshEndpoint\(order\)/);
	assert.match(rent, /\/root\/onstart\.sh/);
	assert.match(rent, /resolveCloreCreateImage/);
	assert.match(rent, /image: resolved\.image/);
	assert.match(rent, /image_tag: resolved\.imageTag/);
	const rerent = read("app/api/cron/fleet-rerent/route.ts");
	assert.match(rerent, /resolveCloreCreateImage/);
	assert.match(rerent, /serverIds/);
	assert.match(rerent, /rentSharedMachine/);
	assert.match(rerent, /serverDenylist/);
	assert.doesNotMatch(
		rent.slice(rent.indexOf("async function rentCloreMachine")),
		/image: cfg\.cloreImage/,
	);
});

test("cancel+rerent create_order uses the latest sha pin, not a cached floating tag", async () => {
	const {
		cloreImageForCreateOrder,
		floatingCloreImage,
		parseCloreImagePin,
		resolveCloreCreateImage,
	} = await import("../lib/fleet/clore-image");
	const IMG = "ghcr.io/contentrewardsai/action-editor-ai-image-video";
	assert.equal(floatingCloreImage(`${IMG}:ai-image-video-sha-5c90df8`), `${IMG}:ai-image-video`);
	// Rows and env from before the rename still say the old spelling.
	assert.equal(
		floatingCloreImage("ghcr.io/contentrewardsai/extensible-content-salad-worker:clore-sha-5c90df8"),
		"ghcr.io/contentrewardsai/extensible-content-salad-worker:clore",
	);
	const pinned = cloreImageForCreateOrder({
		cloreImage: `${IMG}:ai-image-video`,
		pin: { tag: "ai-image-video-sha-2d341de" },
	});
	assert.equal(pinned.image, `${IMG}:ai-image-video-sha-2d341de`);
	assert.equal(pinned.imageTag, "ai-image-video-sha-2d341de");
	assert.equal(pinned.family, "ai-image-video");
	const envWins = cloreImageForCreateOrder({
		cloreImage: `${IMG}:ai-image-video-sha-5c90df8`,
		pin: { tag: "ai-image-video-sha-oldold1" },
		envSha: "7ba1978",
	});
	assert.equal(envWins.image, `${IMG}:ai-image-video-sha-7ba1978`);
	// A CLORE_IMAGE still on the old package rents the new one under its owner.
	const legacy = cloreImageForCreateOrder({
		cloreImage: "ghcr.io/contentrewardsai/extensible-content-salad-worker:clore",
		pin: { tag: "clore-sha-2d341de" },
	});
	assert.equal(legacy.image, `${IMG}:ai-image-video-sha-2d341de`);
	const pin = parseCloreImagePin({
		tag: "ai-image-video-sha-2d341de",
		digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		image: `${IMG}:ai-image-video-sha-2d341de`,
	});
	assert.equal(pin?.tag, "ai-image-video-sha-2d341de");
	const fetched = await resolveCloreCreateImage({
		cloreImage: `${IMG}:ai-image-video`,
		hfMirrorBase: "https://example.test/storage/v1/object/public/models",
		fetchImpl: async (url) => {
			assert.equal(
				String(url),
				"https://example.test/storage/v1/object/public/models/ai-image-video-image.json",
			);
			return new Response(JSON.stringify({ tag: "ai-image-video-sha-3315693" }), { status: 200 });
		},
	});
	assert.equal(fetched.image, `${IMG}:ai-image-video-sha-3315693`);
});

test("create_order payload uses renting_server, currency, and on-demand type", async () => {
	const { buildCreateOrderPayload } = await import("../lib/fleet/providers/clore");
	const p = buildCreateOrderPayload({
		id: 85436,
		image: "ghcr.io/contentrewardsai/action-editor-ai-image-video:ai-image-video",
		currency: "bitcoin",
		command: "node src/controller.mjs",
		sshPassword: "abcDEF123456",
		sshKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDxBYKcQ9PnzsvAAmC+ctH7hcpu8V2TGdxyP256sHVLD clore-fleet",
	});
	assert.equal(p.renting_server, 85436);
	assert.equal(p.currency, "bitcoin");
	assert.equal(p.type, "on-demand");
	assert.equal(p.autossh_entrypoint, true);
	assert.ok(!("id" in p));
	assert.ok(!("spot" in p));
	assert.ok(!("rent_hours" in p));
	assert.equal(typeof p.ssh_key, "string");
});
