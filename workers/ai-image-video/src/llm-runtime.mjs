/**
 * llama-server sidecar for Qwen3.8-27B. Bound to 127.0.0.1 only.
 * Chrome XOR Comfy XOR LLM: caller must have quit Chromium / Python first
 * unless launching GPU-less Chrome as a JS relay after this process owns CUDA/Vulkan.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { availableParallelism } from "node:os";

import { config, llmLaunchEnv, stageNvidiaGlFromDisk } from "./config.mjs";
import { JOB_CANCELLED, jobSignal } from "./job-cancel.mjs";
import { nvidiaGlReadyForLaunch } from "./nvidia-gl-install.mjs";
import { optPath } from "./opt-path.mjs";

let child = null;
/**
 * A llama-server this module does not start: the desktop app's own (stage 7
 * job host, desktop/src/comfy-jobs-host.ts). `start({ withMmproj })` loads the
 * model and answers where to post; completeLlm then neither spawns nor stops one.
 * @type {{ start(opts: { withMmproj: boolean }): Promise<{ origin: string, apiKey?: string }> } | null}
 */
let external = null;
let busy = false;
let operatorWanted = false;
let inFlight = 0;

/** Hand completeLlm a server someone else runs (null: back to this module's own). */
export function setExternalLlm(provider) {
	external = provider && typeof provider.start === "function" ? provider : null;
}

export function llmListenHost() {
	return process.env.LLM_HOST || "127.0.0.1";
}

export function llmListenPort() {
	const n = Number(process.env.LLM_PORT || 8080);
	return Number.isFinite(n) && n > 0 ? n : 8080;
}

export function llmOrigin() {
	return `http://${llmListenHost()}:${llmListenPort()}`;
}

export function llmCudaBinPath() {
	return process.env.LLAMA_SERVER_CUDA_BIN || optPath("/opt/llama/llama-server-cuda");
}

/** Prefer a CUDA build when the image baked one; Vulkan zip cannot use the 3090. */
export function llmBinPath() {
	if (process.env.LLAMA_SERVER_BIN) return process.env.LLAMA_SERVER_BIN;
	const cuda = llmCudaBinPath();
	if (existsSync(cuda)) return cuda;
	return optPath("/opt/llama/llama-server");
}

export function llmModelPath() {
	return (
		process.env.LLM_MODEL_PATH ||
		optPath("/opt/llm/Qwen3.8-27B-Q4_K_M.gguf")
	);
}

export function llmBinariesPresent() {
	return existsSync(llmBinPath());
}

export function llmWeightsPresent() {
	return existsSync(llmModelPath());
}

export function llmVisionModelPath() {
	return (
		process.env.LLM_VISION_MODEL_PATH ||
		optPath("/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf")
	);
}

export function llmVisionMmprojPath() {
	return (
		process.env.LLM_VISION_MMPROJ_PATH ||
		process.env.LLM_MMPROJ_PATH ||
		optPath("/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf")
	);
}

export function llmMmprojPath() {
	return llmVisionMmprojPath();
}

export function llmMmprojPresent() {
	return existsSync(llmVisionMmprojPath());
}

/** Vision / layout QC wait on Qwen3-VL 8B + its projector. */
export function llmVisionReady() {
	return existsSync(llmVisionModelPath()) && existsSync(llmVisionMmprojPath());
}

/** Touch this file (no re-rent) to refuse Qwen 3.8 27B language mode. Vision still loads. */
export const NO_LANGUAGE_MODE_FILE = "/opt/ec/no-language-mode";

export function languageModeBlocked() {
	return existsSync(NO_LANGUAGE_MODE_FILE);
}

export function llmEnabled() {
	if (process.env.FLEET_ENABLE_LLM === "0" || process.env.FLEET_ENABLE_LLM === "false") {
		return false;
	}
	return llmBinariesPresent();
}

export function llmAlive() {
	return Boolean(child && child.exitCode == null);
}

export function llmBusy() {
	return busy || inFlight > 0;
}

export function isLlmPinned() {
	return operatorWanted;
}

export function llmStatus() {
	return {
		enabled: llmEnabled(),
		binaries: llmBinariesPresent(),
		weights: llmWeightsPresent(),
		mmproj: llmMmprojPresent(),
		visionReady: llmVisionReady(),
		alive: llmAlive(),
		withMmproj: startedWithMmproj,
		onCpu: startedOnCpu,
		pinned: operatorWanted,
		busy: llmBusy(),
		origin: llmOrigin(),
		modelPath: llmModelPath(),
		visionModelPath: llmVisionModelPath(),
		mmprojPath: llmVisionMmprojPath(),
	};
}

/** Node's TypeError("fetch failed") hides ECONNRESET / llama dying mid-POST. */
export function describeLlmFetchError(err, { died = false } = {}) {
	const cause =
		err && typeof err === "object" && "cause" in err && err.cause
			? err.cause
			: null;
	const detail =
		(cause && (cause.code || cause.message)) ||
		(err instanceof Error ? err.message : String(err ?? "fetch failed"));
	if (died) return `llama-server exited during completion (${detail})`;
	return `llama-server fetch failed (${detail})`;
}

/** llama-server 503 while the GGUF (and optional mmproj) is still in VRAM. */
export function isLlmLoadingResponse(status, json) {
	if (status === 503) return true;
	const raw =
		json && typeof json === "object"
			? json.error?.message || json.error || json.status
			: json;
	return /loading model/i.test(String(raw ?? ""));
}

/**
 * /health is the readiness probe. /v1/models can 200 as soon as HTTP is up,
 * while completions still return 503 "Loading model".
 */
export async function waitForLlm(timeoutMs = 180_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!llmAlive()) return false;
		try {
			const res = await fetch(`${llmOrigin()}/health`, {
				signal: AbortSignal.timeout(2_000),
			});
			if (res.ok) return true;
		} catch {
			// not up yet, or health hung
		}
		await new Promise((r) => setTimeout(r, 400));
	}
	return false;
}

let startedWithMmproj = false;
let startedOnCpu = false;

/**
 * Leave cores for Node's /pending heartbeat. llama defaulted to all 8 threads
 * and the box went "unhealthy" for 90s while Qwen drew an SVG.
 * LLM_THREADS overrides; LLM_RESERVE_THREADS defaults to 2.
 */
export function llmThreadCount(
	nproc = availableParallelism(),
	reserve = Number(process.env.LLM_RESERVE_THREADS ?? 2),
) {
	const override = Number(process.env.LLM_THREADS);
	if (Number.isFinite(override) && override > 0) return Math.floor(override);
	const hold = Number.isFinite(reserve) && reserve >= 0 ? Math.floor(reserve) : 2;
	const n = Number.isFinite(nproc) && nproc > 0 ? Math.floor(nproc) : 2;
	return Math.max(1, n - hold);
}

/**
 * @param {{ withMmproj?: boolean }} [opts]
 * Qwen3.8-27B-Q4_K_M has no MTP layers — `--spec-type draft-mtp` exits on load.
 * Vision loads Qwen3-VL 8B + F16 mmproj. Text SVG stays on 27B.
 * Flash-attn stays off for vision — Qwen VL projector f32 FA ops fall
 * back to CPU and can hang.
 */
export function llamaArgs(opts = {}) {
	const vision = opts.withMmproj === true && llmVisionReady();
	// The 27B director prompt alone is ~3k tokens. Vision shares a 12 GB card with Chrome.
	const fallbackCtx = vision ? 4096 : 16384;
	const ctx = Number(process.env.LLM_CTX || fallbackCtx);
	const args = [
		"-m",
		vision ? llmVisionModelPath() : llmModelPath(),
		"--host",
		llmListenHost(),
		"--port",
		String(llmListenPort()),
		"-ngl",
		opts.cpu === true ? "0" : "999",
		"-t",
		String(opts.cpu === true ? llmThreadCount(undefined, 1) : llmThreadCount()),
	];
	if (!vision) {
		args.push("-fa", "1");
	}
	args.push(
		"--jinja",
		"-c",
		String(Number.isFinite(ctx) && ctx > 0 ? ctx : fallbackCtx),
		"--cache-type-k",
		"q4_0",
		"--cache-type-v",
		"q4_0",
		"--parallel",
		"1",
		"--reasoning",
		"auto",
	);
	if (vision) {
		args.push("--mmproj", llmVisionMmprojPath());
		if (opts.cpu === true) args.push("--no-mmproj-offload");
	}
	return args;
}

/**
 * Is anything holding the LLM port, whoever owns it?
 *
 * Only a refused connection proves the port is free. A connect that succeeds
 * and a connect that hangs are both "occupied" — a llama-server still loading
 * weights accepts the socket long before it answers, and that state is exactly
 * the one worth clearing.
 */
export function llmPortListening(timeoutMs = 1_000) {
	return new Promise((resolve) => {
		const sock = net.connect({ host: llmListenHost(), port: llmListenPort() });
		const done = (listening) => {
			sock.destroy();
			resolve(listening);
		};
		sock.setTimeout(timeoutMs);
		sock.once("connect", () => done(true));
		sock.once("timeout", () => done(true));
		sock.once("error", () => done(false));
	});
}

/**
 * Kill a llama-server this process did not spawn.
 *
 * llama-server outlives the Node process that started it, so a worker restart
 * leaves the old server holding the port while `child` starts out null. Every
 * ownership check here reads that handle, which makes the orphan invisible:
 * `startLlm` sees nothing running and spawns a replacement that cannot bind,
 * and `stopLlm` returns immediately without killing anything. Requests keep
 * landing on the stale server either way.
 *
 * That is how a vision job fails with "image input is not supported" — the
 * orphan was started without --mmproj and nothing can replace it — and how the
 * same job on another box instead hangs until the completion timeout.
 *
 * So ownership is decided by the port rather than the handle.
 */
export async function reapForeignLlm() {
	if (llmAlive()) return false;
	if (!(await llmPortListening())) return false;
	console.warn(`[llm] foreign llama-server holds ${llmOrigin()} — reaping`);
	for (const signal of ["TERM", "KILL"]) {
		try {
			spawnSync("pkill", [`-${signal}`, "-f", "llama-server"]);
		} catch {
			// No pkill in the image: the port check below reports the failure.
		}
		for (let i = 0; i < 20; i += 1) {
			if (!(await llmPortListening(500))) {
				// The orphan's flags are unknowable, and the tracked value described
				// a process that is now gone.
				startedWithMmproj = false;
				return true;
			}
			await new Promise((r) => setTimeout(r, 500));
		}
	}
	console.error(`[llm] could not free ${llmOrigin()}`);
	return false;
}

export async function startLlm(opts = {}) {
	const wait = opts.wait !== false;
	const wantMmproj = opts.withMmproj === true && llmVisionReady();
	const wantCpu = opts.cpu === true;
	if (llmAlive()) {
		if (wantMmproj === startedWithMmproj && wantCpu === startedOnCpu) {
			return wait ? waitForLlm() : true;
		}
		console.log(
			`[llm] restarting to ${wantCpu !== startedOnCpu ? (wantCpu ? "run on the CPU" : "run on the card") : wantMmproj ? "load Qwen3-VL 8B" : "drop vision / load 27B"}`,
		);
		await stopLlm();
	}
	if (!llmEnabled()) {
		console.warn("[llm] llama-server binary missing at", llmBinPath());
		return false;
	}
	if (!wantMmproj && languageModeBlocked()) {
		console.warn("[llm] language mode disabled on this box");
		return false;
	}
	if (wantMmproj) {
		if (!llmVisionReady()) {
			console.warn("[llm] Qwen3-VL 8B missing at", llmVisionModelPath());
			return false;
		}
	} else if (!llmWeightsPresent()) {
		console.warn("[llm] GGUF missing at", llmModelPath());
		return false;
	}
	// A leftover server from a previous worker process would own the port and
	// silently answer everything this one is about to start.
	await reapForeignLlm();
	if (!wantCpu) {
		// Started mid-install, the server keeps llvmpipe for its whole life.
		await nvidiaGlReadyForLaunch();
		// Stage host NVIDIA GL/Vulkan before building env so pickNvidiaIcd sees
		// a loadable libGLX_nvidia instead of a relative ICD path that 404s.
		stageNvidiaGlFromDisk();
	}
	const bin = llmBinPath();
	startedWithMmproj = wantMmproj;
	startedOnCpu = wantCpu;
	// The llama.cpp CUDA image's binary loads its backends at run time and
	// carries every CPU variant beside libggml-cuda.so, so the same binary with
	// no device visible is the CPU build.
	child = spawn(bin, llamaArgs({ withMmproj: startedWithMmproj, cpu: wantCpu }), {
		cwd: "/opt/llama",
		env: wantCpu ? { ...llmLaunchEnv(), CUDA_VISIBLE_DEVICES: "" } : llmLaunchEnv(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", (d) => process.stdout.write(`[llm] ${d}`));
	child.stderr?.on("data", (d) => process.stderr.write(`[llm] ${d}`));
	child.on("exit", (code) => {
		console.log(`[llm] exited ${code}`);
		child = null;
		busy = false;
		inFlight = 0;
	});
	if (!wait) return true;
	return waitForLlm();
}

export async function stopLlm() {
	// "Stop the LLM" has to mean the port is free afterwards, or an operator
	// clearing a wedged box gets an ok back while the orphan keeps serving.
	if (!child) {
		await reapForeignLlm();
		return;
	}
	const proc = child;
	child = null;
	busy = false;
	inFlight = 0;
	await new Promise((resolve) => {
		const t = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// gone
			}
			resolve();
		}, 8_000);
		proc.once("exit", () => {
			clearTimeout(t);
			resolve();
		});
		try {
			proc.kill("SIGTERM");
		} catch {
			clearTimeout(t);
			resolve();
		}
	});
}

/**
 * Support pin. enabled=true starts the server and keeps gpuMode=llm after jobs.
 * enabled=false clears the pin; caller switchToIdle.
 */
export async function setLlmWanted(enabled, opts = {}) {
	if (!llmEnabled()) {
		return { ok: false, error: "llama-server binary missing — rebuild CLORE_IMAGE" };
	}
	if (enabled && languageModeBlocked()) {
		return {
			ok: false,
			error: "this box does not run language mode (Chrome, Comfy, and vision only)",
		};
	}
	if (enabled && !llmWeightsPresent()) {
		return { ok: false, error: "qwen38-27b GGUF is not on disk — prefetch first" };
	}
	operatorWanted = enabled === true;
	const wait = opts.wait !== false;
	if (operatorWanted) {
		const ok = await startLlm({ wait });
		if (wait && !ok) {
			operatorWanted = false;
			return { ok: false, error: "llama-server failed to become ready" };
		}
		if (!wait) return { ok: true, starting: true, ...llmStatus() };
	} else {
		await stopLlm();
	}
	return { ok: true, ...llmStatus() };
}

function imageParts(images) {
	if (!Array.isArray(images) || images.length === 0) return [];
	const parts = [];
	for (const img of images) {
		if (!img || typeof img !== "object") continue;
		const b64 = typeof img.b64 === "string" ? img.b64 : "";
		if (!b64) continue;
		const mime =
			typeof img.mime === "string" && img.mime.trim()
				? img.mime.trim()
				: "image/jpeg";
		parts.push({
			type: "image_url",
			image_url: { url: `data:${mime};base64,${b64}` },
		});
	}
	return parts;
}

function buildMessages(opts) {
	if (Array.isArray(opts.messages) && opts.messages.length > 0) {
		return opts.messages;
	}
	const prompt = typeof opts.prompt === "string" ? opts.prompt : "";
	const images = imageParts(opts.images);
	const messages = [];
	if (typeof opts.systemPrompt === "string" && opts.systemPrompt.trim()) {
		messages.push({ role: "system", content: opts.systemPrompt });
	}
	if (images.length > 0) {
		messages.push({
			role: "user",
			content: [...images, { type: "text", text: prompt || "Describe the image." }],
		});
	} else {
		messages.push({ role: "user", content: prompt });
	}
	return messages;
}

/**
 * llama-server does not send response headers until generation finishes.
 * Node fetch (undici) defaults headersTimeout to 300s and throws
 * UND_ERR_HEADERS_TIMEOUT — the 180s AbortSignal and the 480s vision
 * deadline never get a chance. node:http has no separate headers timer.
 */
function postLlmCompletion(body, timeoutMs, target = null) {
	const payload = JSON.stringify(body);
	const origin = new URL(`${target?.origin ?? llmOrigin()}/v1/chat/completions`);
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: origin.hostname,
				port: origin.port,
				path: origin.pathname,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(payload),
					...(target?.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}),
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					clearTimeout(timer);
					const text = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						json = null;
					}
					const status = res.statusCode ?? 502;
					resolve({ ok: status >= 200 && status < 300, status, json });
				});
				res.on("error", (e) => {
					clearTimeout(timer);
					reject(e);
				});
			},
		);
		const timer = setTimeout(() => {
			req.destroy();
			const err = new Error("timeout");
			err.code = "ETIMEDOUT";
			reject(err);
		}, timeoutMs);
		// The job was cancelled from its row: drop the request instead of
		// waiting out a completion nobody reads (job-cancel.mjs).
		const signal = jobSignal();
		const onCancel = () => {
			clearTimeout(timer);
			req.destroy();
			const err = new Error(JOB_CANCELLED);
			err.cancelled = true;
			reject(err);
		};
		if (signal) {
			if (signal.aborted) onCancel();
			else signal.addEventListener("abort", onCancel, { once: true });
		}
		req.on("close", () => signal?.removeEventListener("abort", onCancel));
		req.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		req.write(payload);
		req.end();
	});
}

/** The design pass keeps the outline. The trace stays out of the next prompt. */
function stripThinking(text) {
	return String(text ?? "")
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<think>[\s\S]*$/i, "")
		.trim();
}

export async function completeLlm(opts = {}) {
	const messages = buildMessages(opts);
	const hasImages = messages.some((m) => Array.isArray(m?.content));
	if (
		messages.length === 0 ||
		(messages.length === 1 &&
			!hasImages &&
			!(typeof messages[0]?.content === "string" && messages[0].content.trim()))
	) {
		const err = new Error("prompt is required");
		err.status = 400;
		throw err;
	}
	if (hasImages && !llmVisionReady()) {
		const err = new Error(
			"qwen3vl-8b is not on disk — prefetch qwen3vl-8b first",
		);
		err.status = 409;
		throw err;
	}
	const withMmproj = hasImages && llmVisionReady();
	// The desktop's server: it loads the model and says where; nothing here to start or stop.
	const target = external ? await external.start({ withMmproj }) : null;
	if (!target && hasImages && llmAlive() && !startedWithMmproj) {
		await stopLlm();
	}
	const ensureStarted = async () => {
		const started = await startLlm({ withMmproj });
		if (!started) {
			const err = new Error(
				withMmproj
					? llmVisionReady()
						? "llama-server failed to start"
						: "qwen3vl-8b is not on disk — prefetch qwen3vl-8b first"
					: llmWeightsPresent()
						? "llama-server failed to start"
						: "qwen38-27b GGUF is not on disk",
			);
			err.status = 409;
			throw err;
		}
	};
	if (target) {
		// started by its owner
	} else if (!llmAlive()) {
		await ensureStarted();
	} else if (!(await waitForLlm())) {
		if (!llmAlive()) await ensureStarted();
		else {
			const err = new Error("llama-server failed to become ready");
			err.status = 503;
			throw err;
		}
	}
	const body = {
		model: config.llmModelId || "qwen38-27b",
		messages,
		max_tokens: Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 512,
		temperature: opts.temperature == null ? 0.7 : Number(opts.temperature),
		chat_template_kwargs: { enable_thinking: opts.thinking === true },
	};
	if (Array.isArray(opts.tools) && opts.tools.length > 0) {
		body.tools = opts.tools;
		if (opts.tool_choice) body.tool_choice = opts.tool_choice;
	}
	// Constrained decoding: llama-server compiles the schema to a grammar. A
	// schema it rejects (400) is dropped once and the prompt alone has to do.
	if (opts.schema && typeof opts.schema === "object" && !Array.isArray(opts.schema)) {
		body.response_format = {
			type: "json_schema",
			json_schema: { name: "out", schema: opts.schema },
		};
	}
	let droppedSchema = false;
	inFlight += 1;
	busy = true;
	try {
		const loadDeadline = Date.now() + 180_000;
		const completeTimeoutMs = 180_000;
		let res;
		let json = null;
		for (;;) {
			try {
				res = await postLlmCompletion(body, completeTimeoutMs, target);
			} catch (e) {
				const err = new Error(describeLlmFetchError(e, { died: !target && !llmAlive() }));
				err.status = 502;
				throw err;
			}
			json = res.json;
			if (res.ok) break;
			if (isLlmLoadingResponse(res.status, json) && Date.now() < loadDeadline) {
				await new Promise((r) => setTimeout(r, 800));
				continue;
			}
			if (res.status === 400 && body.response_format && !droppedSchema) {
				droppedSchema = true;
				console.warn(
					"[llm] llama-server rejected the JSON schema; answering without it:",
					json?.error?.message ?? json?.error ?? "",
				);
				delete body.response_format;
				continue;
			}
			const err = new Error(
				(json && (json.error?.message || json.error)) || `llama-server ${res.status}`,
			);
			err.status = res.status;
			throw err;
		}
		const message = json?.choices?.[0]?.message ?? {};
		const text = opts.thinking === true
			? stripThinking(message.content ?? "")
			: (message.content ?? "");
		const usage = json?.usage ?? null;
		const timings = json?.timings ?? null;
		return {
			text: String(text ?? ""),
			finishReason: json?.choices?.[0]?.finish_reason ?? null,
			message,
			tool_calls: message.tool_calls ?? null,
			usage,
			timings,
			prompt_tok_s: timings?.prompt_per_second ?? null,
			predicted_tok_s: timings?.predicted_per_second ?? null,
		};
	} finally {
		inFlight = Math.max(0, inFlight - 1);
		if (inFlight === 0) busy = false;
	}
}

/**
 * Allowlisted tool loop. Each tool_call is POSTed to toolUrl (app
 * /api/fleet/agent-tool). Tokens stay on the app.
 */
export async function runLlmAgent(opts = {}) {
	const prompt = typeof opts.prompt === "string" ? opts.prompt : "";
	if (!prompt.trim()) {
		const err = new Error("prompt is required");
		err.status = 400;
		throw err;
	}
	const maxRounds = Math.min(16, Math.max(1, Number(opts.maxRounds) || 8));
	const tools = Array.isArray(opts.tools) ? opts.tools : [];
	const toolUrl = typeof opts.toolUrl === "string" ? opts.toolUrl : "";
	const toolHeaders =
		opts.toolHeaders && typeof opts.toolHeaders === "object"
			? opts.toolHeaders
			: {};
	const allow = Array.isArray(opts.allowlist) ? opts.allowlist : [];
	const messages = [];
	if (typeof opts.systemPrompt === "string" && opts.systemPrompt.trim()) {
		messages.push({ role: "system", content: opts.systemPrompt });
	}
	messages.push({ role: "user", content: prompt });
	const rounds = [];
	for (let i = 0; i < maxRounds; i++) {
		const out = await completeLlm({
			messages,
			tools,
			temperature: opts.temperature == null ? 0.2 : Number(opts.temperature),
			maxTokens: Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 1024,
		});
		const toolCalls = Array.isArray(out.tool_calls) ? out.tool_calls : [];
		messages.push(out.message ?? { role: "assistant", content: out.text });
		if (toolCalls.length === 0) {
			return { text: out.text, rounds, messages };
		}
		for (const tc of toolCalls) {
			const name = String(tc.function?.name ?? tc.name ?? "").trim();
			let args = {};
			try {
				args =
					typeof tc.function?.arguments === "string"
						? JSON.parse(tc.function.arguments)
						: (tc.function?.arguments ?? {});
			} catch {
				args = {};
			}
			if (allow.length > 0 && !allow.includes(name)) {
				const refused = { error: `tool not on allowlist: ${name}` };
				rounds.push({ name, refused: true });
				messages.push({
					role: "tool",
					tool_call_id: tc.id,
					content: JSON.stringify(refused),
				});
				continue;
			}
			if (!toolUrl) {
				const refused = { error: "toolUrl missing" };
				rounds.push({ name, error: refused.error });
				messages.push({
					role: "tool",
					tool_call_id: tc.id,
					content: JSON.stringify(refused),
				});
				continue;
			}
			try {
				const res = await fetch(toolUrl, {
					method: "POST",
					headers: { "Content-Type": "application/json", ...toolHeaders },
					body: JSON.stringify({ tool: name, args, scheduleId: opts.scheduleId }),
				});
				const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
				rounds.push({ name, ok: res.ok });
				messages.push({
					role: "tool",
					tool_call_id: tc.id,
					content: JSON.stringify(json),
				});
			} catch (e) {
				const err = { error: e?.message ?? String(e) };
				rounds.push({ name, error: err.error });
				messages.push({
					role: "tool",
					tool_call_id: tc.id,
					content: JSON.stringify(err),
				});
			}
		}
	}
	return { text: "", rounds, messages, capped: true };
}
