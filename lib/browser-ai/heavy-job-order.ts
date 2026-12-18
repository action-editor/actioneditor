/**
 * The order heavy jobs run in for a topic video made in one tab.
 *
 * A topic video can need the LLM (plan), pictures (a cloud box's), Kokoro
 * (narration), Whisper (captions) and the WebCodecs export in one session. All
 * of them go through the browser-AI manager and `work-gate.ts` (one heavy job
 * per tab); this module sequences them so no step holds two leases:
 *
 *   plan (LLM) → release the LLM lease → images (a box draws them; the tab
 *   holds no model) → narration (Kokoro, light, may overlap) → captions
 *   (Whisper) → export (render).
 *
 * The LLM stays resident through the pictures on every device: the picture
 * model that once had to fit beside it in the tab (SD-Turbo) was removed
 * 2026-11-21. Pure: every dependency is injected, so the test runs it against
 * a fake manager and fake gate.
 */

import type { ModelFamily } from "./types";
import type { RunExclusiveOptions, WorkClass } from "./work-gate";

export type TopicStep = "plan" | "images" | "narration" | "captions" | "export";

/** The gate class each step runs under. `narration` is light (Kokoro). */
export const STEP_WORK_CLASS: Record<TopicStep, WorkClass> = {
	plan: "llm-generate",
	images: "diffusion",
	narration: "tts",
	captions: "stt",
	export: "render",
};

/** The model family a step leases, when it leases one. */
export const STEP_FAMILY: Partial<Record<TopicStep, ModelFamily>> = {
	plan: "llm",
	narration: "kokoro",
	captions: "whisper",
};

/** The order the steps run in. Narration overlaps nothing heavy by class, but still runs after images. */
export const TOPIC_STEP_ORDER: readonly TopicStep[] = [
	"plan",
	"images",
	"narration",
	"captions",
	"export",
];

export interface LeaseLike {
	release(): void;
}

export interface HeavyJobDeps {
	runExclusive: <T>(cls: WorkClass, opts: RunExclusiveOptions, fn: () => Promise<T>) => Promise<T>;
	acquire: (family: ModelFamily, opts: { reason: string; signal?: AbortSignal }) => Promise<LeaseLike>;
	signal?: AbortSignal;
	onStep?: (step: TopicStep, phase: "start" | "done" | "skipped") => void;
}

export interface TopicStepWork<T = unknown> {
	/** The step's work; it receives the step's lease (if any) and must not acquire another. */
	run: (lease: LeaseLike | null) => Promise<T>;
	/** A step the deck does not need (no narration, captions off) is skipped. */
	enabled?: boolean;
}

export type TopicJobPlan = Partial<Record<TopicStep, TopicStepWork>>;

export interface TopicJobResult {
	results: Partial<Record<TopicStep, unknown>>;
	/** Every lease and gate event in order, for the test and the work list. */
	trace: string[];
}

/**
 * Run the steps of `plan` in {@link TOPIC_STEP_ORDER}, one gate class and at
 * most one model lease at a time.
 */
export async function runTopicVideoJobs(
	plan: TopicJobPlan,
	deps: HeavyJobDeps,
): Promise<TopicJobResult> {
	const trace: string[] = [];
	const results: Partial<Record<TopicStep, unknown>> = {};

	for (const step of TOPIC_STEP_ORDER) {
		const work = plan[step];
		if (!work || work.enabled === false) {
			deps.onStep?.(step, "skipped");
			continue;
		}
		if (deps.signal?.aborted) throw new Error("Stopped");

		deps.onStep?.(step, "start");
		const cls = STEP_WORK_CLASS[step];
		const family = STEP_FAMILY[step];
		trace.push(`gate:${cls}:start`);
		const value = await deps.runExclusive(cls, { label: `topic video: ${step}`, signal: deps.signal }, async () => {
			let lease: LeaseLike | null = null;
			if (family) {
				trace.push(`lease:${family}:acquire`);
				lease = await deps.acquire(family, { reason: `topic video: ${step}`, signal: deps.signal });
			}
			try {
				return await work.run(lease);
			} finally {
				// The lease goes back before the gate does, so the next step never
				// sees two families held at once.
				if (lease && family) {
					lease.release();
					trace.push(`lease:${family}:release`);
				}
			}
		});
		trace.push(`gate:${cls}:end`);
		results[step] = value;
		deps.onStep?.(step, "done");
	}

	return { results, trace };
}
