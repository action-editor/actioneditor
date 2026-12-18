/**
 * What a computer can run, from its memory, processor and graphics card: the
 * desktop app reads the hardware once and picks sizes for the native helpers
 * (captions model, language model, how many threads), so a weak laptop gets
 * small models that finish and a strong one gets better ones.
 *
 * Pure: the app's main process supplies the facts (desktop/src/native), and
 * the unit test supplies made-up ones. The sizes are starting points chosen
 * from the models' published memory needs; none has been timed on real
 * hardware yet.
 */

export type GpuKind = "apple" | "discrete" | "integrated" | "none";

export interface HardwareFacts {
	/** Installed memory in GB. */
	ramGb: number;
	/** Logical processor cores. */
	cores: number;
	gpu: GpuKind;
	/** Memory on a discrete card in GB, when known. Apple chips share system memory. */
	vramGb?: number;
}

export type Tier = "low" | "mid" | "high";

export interface HardwarePlan {
	tier: Tier;
	/** whisper.cpp model for captions. */
	whisperModel: "tiny" | "base" | "small";
	/** Largest local language model worth offering, by parameter count; null means none. */
	llmSize: "1B" | "3B" | "7B" | null;
	/** Threads a native helper may use, leaving the interface responsive. */
	threads: number;
	/** Whether helpers should use the graphics card. */
	useGpu: boolean;
}

/** Memory a model can count on: a discrete card's own, or part of what an Apple chip shares. */
function modelMemoryGb(facts: HardwareFacts): number {
	if (facts.gpu === "discrete" && facts.vramGb) return facts.vramGb;
	if (facts.gpu === "apple") return facts.ramGb * 0.6;
	return 0;
}

export function tierFor(facts: HardwareFacts): Tier {
	const ram = Number.isFinite(facts.ramGb) ? facts.ramGb : 0;
	const cores = Number.isFinite(facts.cores) ? facts.cores : 1;
	// 7.5, not 8: an "8 GB" machine reports a little less (a c7i.xlarge shows about 7.6 GB).
	if (ram < 7.5 || cores < 4) return "low";
	const gpuMemory = modelMemoryGb(facts);
	// 15, not 16: a "16 GB" machine reports a little less (an m7i.xlarge shows 15.3 GB).
	if (ram >= 15 && cores >= 8 && gpuMemory >= 6) return "high";
	return "mid";
}

export function planFor(facts: HardwareFacts): HardwarePlan {
	const tier = tierFor(facts);
	const cores = Math.max(1, Math.floor(Number.isFinite(facts.cores) ? facts.cores : 1));
	// Two cores stay with the interface and the preview; never more than eight (returns fall off).
	const threads = Math.max(1, Math.min(8, cores - 2));
	const useGpu = facts.gpu === "apple" || (facts.gpu === "discrete" && (facts.vramGb ?? 0) >= 2);
	if (tier === "low") {
		return { tier, whisperModel: "tiny", llmSize: null, threads, useGpu };
	}
	if (tier === "mid") {
		// A language model needs room beside the editor: 1B at 8 GB, 3B from 16 GB (reported as 15 and up).
		return { tier, whisperModel: "base", llmSize: facts.ramGb >= 15 ? "3B" : "1B", threads, useGpu };
	}
	return { tier, whisperModel: "small", llmSize: modelMemoryGb(facts) >= 10 ? "7B" : "3B", threads, useGpu };
}
