/**
 * Chrome XOR ComfyUI XOR llama-server. A mutex flag is not enough — Chromium
 * must quit, Python must /free, and llama-server must stop before the other
 * runtime starts (GPU-less Chrome may stay up only after LLM already owns the card).
 */

export type GpuMode = "chrome" | "comfy" | "llm" | "idle";

export function gpuHoldsCard(mode: GpuMode): boolean {
	return mode === "comfy" || mode === "llm";
}

export function canStartComfy(opts: {
	gpuMode: GpuMode;
	chromeActiveJobs: number;
	chromeContexts: number;
	llmBusy?: boolean;
}): { ok: boolean; reason?: string } {
	if (opts.llmBusy) return { ok: false, reason: "llm completion in-flight" };
	if (opts.chromeActiveJobs > 0) {
		return { ok: false, reason: "chrome jobs in-flight" };
	}
	if (opts.chromeContexts > 0) {
		return { ok: false, reason: "chrome contexts still open" };
	}
	if (opts.gpuMode === "comfy") return { ok: true };
	return { ok: true };
}

export function canStartChrome(opts: {
	gpuMode: GpuMode;
	comfyBusy: boolean;
	comfyAlive: boolean;
	llmBusy?: boolean;
	llmAlive?: boolean;
	llmPinned?: boolean;
}): { ok: boolean; reason?: string } {
	if (opts.comfyBusy) return { ok: false, reason: "comfy prompt in-flight" };
	if (opts.llmBusy) return { ok: false, reason: "llm completion in-flight" };
	if (opts.comfyAlive) {
		return { ok: false, reason: "python still alive — /free and stop first" };
	}
	if (opts.llmAlive && !opts.llmPinned) {
		return { ok: false, reason: "llama-server still alive — stop first" };
	}
	return { ok: true };
}

export function canStartLlm(opts: {
	gpuMode: GpuMode;
	chromeActiveJobs: number;
	chromeContexts: number;
	comfyBusy: boolean;
}): { ok: boolean; reason?: string } {
	if (opts.comfyBusy) return { ok: false, reason: "comfy prompt in-flight" };
	if (opts.gpuMode === "llm") return { ok: true };
	if (opts.chromeActiveJobs > 0) {
		return { ok: false, reason: "chrome jobs in-flight" };
	}
	if (opts.chromeContexts > 0) {
		return { ok: false, reason: "chrome contexts still open" };
	}
	return { ok: true };
}

export function nextModeAfterJobs(opts: {
	gpuMode: GpuMode;
	wantChrome: boolean;
	wantComfy: boolean;
	wantLlm?: boolean;
	wantBackground: boolean;
	chromeActiveJobs: number;
	comfyBusy: boolean;
	llmBusy?: boolean;
	llmPinned?: boolean;
}): GpuMode {
	if (opts.chromeActiveJobs > 0 || opts.comfyBusy || opts.llmBusy) {
		return opts.gpuMode;
	}
	if (opts.llmPinned) return "llm";
	if (opts.wantLlm) return "llm";
	if (opts.wantChrome) return "chrome";
	if (opts.wantComfy) return "comfy";
	if (opts.wantBackground) return "chrome";
	return "idle";
}
