/**
 * The Director's heavy steps in the order lib/browser-ai/heavy-job-order.ts
 * prescribes, bound to this tab's model manager and work gate.
 *
 * The in-tab topic video today runs its steps as separate tool calls: the
 * outline (LLM) on the chat turn, the pictures (a cloud box) as the media stage,
 * then narration, captions and the export through `generate_run` or the
 * editor tools. Each tool takes the work gate itself (run-mcp-tool.ts), and the
 * gate is not re-entrant, so the sequencer here does not wrap a step in a gate
 * class of its own; what it adds is the lease discipline between steps: never
 * are two families held at once. The pictures hold no model in the tab.
 */

import {
	type HeavyJobDeps,
	runTopicVideoJobs,
	type TopicJobPlan,
	type TopicJobResult,
} from "../browser-ai/heavy-job-order";
import { aiShotsPending, type MediaStageResult, startMediaStage } from "./storyboard-media";

const NO_LEASE = { release() {} };

/** The sequencer's dependencies over this tab's manager and gate. */
export async function tabHeavyJobDeps(opts: {
	signal?: AbortSignal;
	onStep?: HeavyJobDeps["onStep"];
} = {}): Promise<HeavyJobDeps> {
	const manager = await import("../browser-ai/model-manager");
	return {
		// The step's own tools take the gate (run-mcp-tool.ts); a wrapper here
		// would queue behind them.
		runExclusive: (_cls, _opts, fn) => fn(),
		async acquire(family, o) {
			try {
				return await manager.acquire(family, { reason: o.reason, signal: o.signal, priority: "interactive" });
			} catch {
				// Blocked by the crash guard or refused by the budget: the tool
				// decides for itself when it runs; the order still holds.
				return NO_LEASE;
			}
		},
		signal: opts.signal,
		onStep: opts.onStep,
	};
}

/** Run a plan's steps in order against this tab. */
export async function runTopicStepsInTab(
	plan: TopicJobPlan,
	opts: { signal?: AbortSignal; onStep?: HeavyJobDeps["onStep"] } = {},
): Promise<TopicJobResult> {
	return runTopicVideoJobs(plan, await tabHeavyJobDeps(opts));
}

/**
 * Whether a slide's AI picture would be made in this tab, not on a box. Never
 * since SD-Turbo was removed (2026-11-21): pictures are a box's, and a guest's
 * slide keeps its plate. Kept as the one question the media stage asks.
 */
export async function imagesRunInTab(): Promise<boolean> {
	return false;
}

/** How long the gate is given to pick up a background picture job before "idle" is believed. */
const JOB_PICKUP_MS = 750;

/**
 * The media stage under the sequencer. The caller gets the stage result as
 * soon as the jobs are started, the way it always did; the sequencer keeps
 * the picture model leased in the background until the tab's work is idle,
 * then releases it and re-warms the LLM where a free budget had it unloaded.
 */
export function startMediaStageInOrder(
	opts: Parameters<typeof startMediaStage>[0],
): Promise<MediaStageResult> {
	return new Promise<MediaStageResult>((resolve, reject) => {
		void (async () => {
			const wantsImages = aiShotsPending(opts.slides)
				.filter((shot) => !opts.indexes || opts.indexes.includes(shot.index))
				.some((shot) => shot.kind === "image");
			if (!wantsImages || !(await imagesRunInTab())) {
				startMediaStage(opts).then(resolve, reject);
				return;
			}
			let settled = false;
			try {
				await runTopicStepsInTab({
					images: {
						async run() {
							let stage: MediaStageResult;
							try {
								stage = await startMediaStage(opts);
							} catch (err) {
								settled = true;
								reject(err);
								throw err;
							}
							settled = true;
							resolve(stage);
							if (stage.backgroundJobs.length > 0) {
								const { waitWorkIdle } = await import("../browser-ai/work-gate");
								await new Promise((r) => setTimeout(r, JOB_PICKUP_MS));
								await waitWorkIdle().catch(() => {});
							}
							return stage;
						},
					},
				});
			} catch (err) {
				if (!settled) reject(err);
			}
		})();
	});
}
