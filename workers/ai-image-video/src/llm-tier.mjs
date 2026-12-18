/**
 * Which language model the browser-editor Chrome loads.
 *
 * One image serves every card. The tier is decided once per boot from the
 * card, not from the image tag: a 12 GB card with shader-f16 takes Qwen 3.5
 * 9B, an 8 GB card Qwen 3.5 4B, and anything smaller or without a usable
 * WebGPU adapter the baked Qwen 3 0.6B on the CPU path. The payload script
 * (scripts/load-after-boot.sh) downloads the weights for the chosen tier and
 * the heartbeat reports it, so the app routes language work to the 9B and 4B
 * tiers only (lib/fleet/pending-scan.ts).
 *
 * `WORKER_LLM_TIER` pins a tier for a test or a known card. The decision is
 * written to LLM_TIER_FILE so config.mjs can read it before the GPU gate has
 * settled on the next controller restart (a runtime-pack relaunch), and the
 * payload script can read it when run by hand.
 *
 * No imports from config.mjs or gpu-gate.mjs: config.mjs reads the stored
 * tier through this module, and the gate verdict is passed in.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const LLM_TIERS = ["qwen9b", "qwen4b", "gemma270m"];

/** Qwen 3.5 9B q4f16 holds about 8 GB of VRAM with its KV cache. A 3060 12 GB qualifies. */
export const QWEN9B_MIN_VRAM_MIB = 10240;
/** Qwen 3.5 4B q4f16 needs about 3.9 GB. An 8 GB card qualifies. */
export const QWEN4B_MIN_VRAM_MIB = 6144;

export const LLM_TIER_FILE =
	process.env.WORKER_LLM_TIER_FILE || "/var/lib/openreel/llm-tier.json";

export const TIER_TEXT_MODELS = {
	qwen9b: "Qwen3.5-9B-q4f16_1-MLC",
	qwen4b: "Qwen3.5-4B-q4f16_1-MLC",
	// The tier keeps its old name; its model is Qwen 3 0.6B since Gemma was removed.
	gemma270m: "qwen3-0.6b",
};

export function parseLlmTier(value) {
	const s = String(value ?? "")
		.trim()
		.toLowerCase();
	return LLM_TIERS.includes(s) ? s : null;
}

/**
 * The rule. Both Qwen tiers are q4f16 WebLLM builds, so without shader-f16
 * neither loads whatever the VRAM; that box runs the 0.6B model until a later Vulkan
 * stage turns the adapter up (the controller re-probes when the gate passes).
 *
 * @param {{ vramMiB?: number | null, adapterOk?: boolean | null, shaderF16?: boolean | null }} input
 * @returns {"qwen9b" | "qwen4b" | "gemma270m"}
 */
export function pickLlmTier({ vramMiB, adapterOk, shaderF16 }) {
	if (adapterOk !== true || shaderF16 !== true) return "gemma270m";
	const mib = Number(vramMiB);
	if (!Number.isFinite(mib) || mib <= 0) return "gemma270m";
	if (mib >= QWEN9B_MIN_VRAM_MIB) return "qwen9b";
	if (mib >= QWEN4B_MIN_VRAM_MIB) return "qwen4b";
	return "gemma270m";
}

let vramMiBCache = null;
/** Total VRAM of the first GPU from nvidia-smi, read once. 0 when there is no GPU. */
export function nvidiaVramMiB() {
	if (vramMiBCache !== null) return vramMiBCache;
	try {
		const out = String(
			execFileSync(
				"nvidia-smi",
				["--query-gpu=memory.total", "--format=csv,noheader,nounits"],
				{ timeout: 8000, encoding: "utf8" },
			),
		);
		vramMiBCache = parseVramMiB(out);
	} catch {
		vramMiBCache = 0;
	}
	return vramMiBCache;
}

/** First line of `nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits`. */
export function parseVramMiB(stdout) {
	const first = String(stdout ?? "")
		.split("\n")[0]
		.trim();
	const n = Number.parseInt(first, 10);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/** @returns {{ tier: string, vramMiB?: number, shaderF16?: boolean, source?: string, at?: string } | null} */
export function readStoredLlmTierRecord(file = LLM_TIER_FILE) {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const tier = parseLlmTier(parsed?.tier);
		return tier ? { ...parsed, tier } : null;
	} catch {
		return null;
	}
}

export function readStoredLlmTier(file = LLM_TIER_FILE) {
	return readStoredLlmTierRecord(file)?.tier ?? null;
}

export function writeStoredLlmTier(record, file = LLM_TIER_FILE) {
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
		return true;
	} catch (e) {
		console.warn(`[llm-tier] could not write ${file}:`, e?.message ?? e);
		return false;
	}
}

/**
 * Decide the tier for this boot and remember it.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   gate?: { status?: string, adapter?: { shaderF16?: boolean } | null } | null,
 *   vramMiB?: number,
 *   file?: string,
 *   now?: () => number,
 * }} [input]
 * @returns {{ tier: string, source: "env" | "probe", vramMiB: number, adapterOk: boolean, shaderF16: boolean, gateStatus: string | null }}
 */
export function resolveLlmTier(input = {}) {
	const env = input.env ?? process.env;
	const file = input.file ?? LLM_TIER_FILE;
	const at = new Date(input.now ? input.now() : Date.now()).toISOString();
	const pinned = parseLlmTier(env.WORKER_LLM_TIER);
	const gate = input.gate ?? null;
	const gateStatus = gate?.status ?? null;
	const adapterOk = gateStatus === "pass" && Boolean(gate?.adapter);
	const shaderF16 = adapterOk && gate?.adapter?.shaderF16 === true;
	const vramMiB = Number.isFinite(input.vramMiB) ? Number(input.vramMiB) : nvidiaVramMiB();
	if (pinned) {
		const record = { tier: pinned, source: "env", vramMiB, adapterOk, shaderF16, gateStatus, at };
		writeStoredLlmTier(record, file);
		return record;
	}
	const tier = pickLlmTier({ vramMiB, adapterOk, shaderF16 });
	const record = { tier, source: "probe", vramMiB, adapterOk, shaderF16, gateStatus, at };
	writeStoredLlmTier(record, file);
	return record;
}

/** The in-Chrome text model id the worker page loads for a tier. */
export function tierTextModel(tier) {
	return TIER_TEXT_MODELS[parseLlmTier(tier) ?? "gemma270m"];
}
