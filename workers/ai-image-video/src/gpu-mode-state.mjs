/**
 * gpu-mode-state.mjs — chrome | comfy | llm | idle on this container.
 * Chrome XOR Comfy XOR LLM: quit Chromium, /free Python, stop llama-server
 * before the other runtime starts. GPU-less Chrome may stay up in llm mode
 * as a JS/MCP relay after llama-server owns the card.
 */

import {
	comfyAlive,
	comfyBusy,
	comfyEnabled,
	startComfy,
	stopComfy,
} from "./comfy-runtime.mjs";
import { getLivestreamMode } from "./livestream-state.mjs";
import {
	isLlmPinned,
	languageModeBlocked,
	llmAlive,
	llmBusy,
	startLlm,
	stopLlm,
	waitForLlm,
} from "./llm-runtime.mjs";
import { llmOnlyBox } from "./comfy-install.mjs";

let mode = "idle";

export function getGpuMode() {
	return mode;
}

export function setGpuMode(next) {
	mode = next;
}

export async function switchToComfy(pool) {
	if (llmOnlyBox()) {
		throw new Error("this box stays on Qwen 3.8");
	}
	if (getLivestreamMode() === "live") {
		throw new Error("livestreamMode=live; compositor holds Chrome and GPU");
	}
	if (llmBusy()) throw new Error("llm completion in-flight");
	const chromeActiveJobs = await pool.totalActiveJobs();
	if (chromeActiveJobs > 0) throw new Error("chrome jobs in-flight");
	if (pool.size() > 0) {
		await pool.shutdown();
	}
	// Always reap — llama-server outlives a worker restart, so llmAlive()
	// (the child handle) can be false while 17GB of Qwen still holds the card.
	await stopLlm();
	const ok = await startComfy();
	if (!ok) throw new Error("comfy failed to start");
	mode = "comfy";
}

export async function switchToChrome() {
	if (process.env.WORKER_NO_CHROME === "1") {
		throw new Error("this image does not run Chrome (Comfy only)");
	}
	if (comfyBusy()) throw new Error("comfy prompt in-flight");
	if (llmBusy()) throw new Error("llm completion in-flight");
	if (comfyAlive()) await stopComfy();
	if (!isLlmPinned()) await stopLlm();
	if (isLlmPinned() && llmAlive()) {
		mode = "llm";
		return;
	}
	mode = "chrome";
}

export async function switchToLlm(pool, opts = {}) {
	if (comfyEnabled() && !llmOnlyBox()) {
		throw new Error(
			"this image does not run LLM mode (Comfy only)",
		);
	}
	if (getLivestreamMode() === "live") {
		throw new Error("livestreamMode=live; compositor holds Chrome and GPU");
	}
	if (comfyBusy()) throw new Error("comfy prompt in-flight");
	const chromeActiveJobs = await pool.totalActiveJobs();
	if (chromeActiveJobs > 0 && mode !== "llm") {
		throw new Error("chrome jobs in-flight");
	}
	if (mode !== "llm" && pool.size() > 0) {
		await pool.shutdown();
	}
	if (comfyAlive()) await stopComfy();
	const waitReady = opts.waitReady !== false;
	const wantMmproj = opts.withMmproj === true;
	if (!wantMmproj && languageModeBlocked()) {
		throw new Error(
			"this box does not run language mode (Chrome, Comfy, and vision only)",
		);
	}
	const ok = await startLlm({
		wait: waitReady,
		withMmproj: opts.withMmproj === true,
	});
	if (!ok) throw new Error("llm failed to start");
	if (waitReady) {
		mode = "llm";
		return;
	}
	void waitForLlm().then((ready) => {
		if (ready) mode = "llm";
	});
}

export async function switchToIdle(pool) {
	if (isLlmPinned()) return;
	if ((await pool.totalActiveJobs()) > 0) return;
	if (comfyBusy()) return;
	if (llmBusy()) return;
	if (pool.size() > 0) await pool.shutdown();
	if (comfyAlive()) await stopComfy();
	await stopLlm();
	mode = "idle";
}
