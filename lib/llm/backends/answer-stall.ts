/**
 * lib/llm/backends/answer-stall.ts: when a model in the tab is stuck, and when it is only slow.
 *
 * A layout check once stood still for 16 minutes with the graphics chip idle: a picture question
 * was never answered, and nothing was watching. The model's worker (public/wllama/llm-worker.js)
 * says when a step is finished (a piece of the prompt read, a word written) and, every few seconds
 * in between, whether the model's program is calculating. One step takes minutes on a slow
 * processor and seconds on a graphics chip, and a program that only waits is given up on much
 * sooner than one that calculates.
 *
 * Pure: no DOM, no worker.
 */

/** What the model's steps wait for: a graphics chip, one played by the processor (SwiftShader), or the processor alone. */
export type ModelRunsOn = "chip" | "software-chip" | "processor";

const MINUTE = 60_000;
/**
 * Nothing finished and the program waits: for the graphics chip, or for nothing that will ever
 * come. A chip has seconds of work in a step, and a weak one a minute or two in the first, which
 * also prepares its programs.
 */
const WAITING_MS = 5 * MINUTE;
/** Nothing finished and the program calculates, on a machine with a graphics chip. */
const CALCULATING_MS = 10 * MINUTE;
/** The same with none: a picture took about seven minutes on a free machine's two processors (2026-12-25). */
const SLOW_MS = 30 * MINUTE;
/** What one look can add: Chrome slows the timers of a hidden page to one a minute, and a computer that slept has not seen the model stand still. */
const LONGEST_LOOK_MS = 65_000;

/** Follows a model from now on. Ask `stuck` every few seconds while something is due from it. */
export function createAnswerWatch(runsOn: ModelRunsOn, now: number) {
	const waitingMs = runsOn === "software-chip" ? SLOW_MS : WAITING_MS;
	const calculatingMs = runsOn === "chip" ? CALCULATING_MS : SLOW_MS;
	let lookedAt = now;
	/** Since the last finished step. */
	let still = 0;
	/** Of that, since the program was last found calculating. */
	let waiting = 0;
	return {
		/** A step is finished. */
		step(): void {
			still = 0;
			waiting = 0;
		},
		/** What the program does in the meantime. */
		pulse(calculating: boolean): void {
			if (calculating) waiting = 0;
		},
		/** True once what is due will not come. */
		stuck(at: number): boolean {
			const passed = Math.min(Math.max(0, at - lookedAt), LONGEST_LOOK_MS);
			lookedAt = at;
			still += passed;
			waiting += passed;
			return waiting >= waitingMs || still >= calculatingMs;
		},
	};
}

/**
 * WebGPU lost the device under a running generation: Chrome's GPU process
 * reset or ran out of memory, and every buffer went with it ("mapAsync …
 * Buffer was unmapped before mapping was resolved", "Device was lost"). The
 * weights are gone but the same model loads again on a fresh device. QA
 * 2026-11-09: the webinar's clip ideas lost the device 20-24 min into each of
 * three runs, each time on a different chunk, and the retry answered the very
 * prompt that had failed a minute after it started.
 */
const GPU_LOST_SIGNATURES = ["unmapped before mapping was resolved", "device was lost", "device lost", "gpudevice was destroyed"];

export function isGpuLostError(message: string): boolean {
	const lower = message.toLowerCase();
	return GPU_LOST_SIGNATURES.some((sig) => lower.includes(sig));
}

/** The model has to be loaded again before it answers anything: it stands still, its program ended, or the graphics chip was reset. */
export class ModelGoneError extends Error {
	constructor(
		/** This question was only waiting its turn behind the one it happened to. */
		readonly inLine: boolean,
		/** What the browser said, when it said anything. */
		readonly reason: string | null = null,
	) {
		super(reason ?? "The model stopped answering.");
	}
}

/** Said when the second try ends like the first. */
export function modelGoneMessage(label: string | null | undefined, reason: string | null): string {
	const name = label?.trim() || "The model";
	return `${name} stopped answering on this device, and again after it was loaded anew${reason ? ` (${reason.slice(0, 200)})` : ""}. Close other tabs and apps that use a lot of memory or the graphics chip, reload this page and try again.`;
}
