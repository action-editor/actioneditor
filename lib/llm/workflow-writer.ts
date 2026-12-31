/**
 * What writes a HighLevel workflow's clip ideas and captions, and what happens when it fails: the AI
 * key the job runs on (./own-keys/job-key.ts) or, with no key, the model on the machine
 * (lib/fleet/own-machine-language.ts): the agency's, the location's, or this site's for a paid run.
 *
 * Other work goes on without a model that failed: stock copy stands in for a caption, and ideas are
 * cut at the pauses. A workflow's next step uses the result before anybody looks at it, and a paid
 * run is charged for it, so there the job ends, with a line its step reports.
 */

import type { TaskCategory } from "./backends/task-model-registry";
import { getWorkerTaskModel, type WorkerTaskModelOverride } from "./engine";
import { jobKeyFor, workflowKeyFailed } from "./own-keys/job-key";
import type { OwnKeyUse } from "./own-keys/uses";

/**
 * For the model forced for one such job (forceWorkerTaskModel). `mustStop` gives an error with `line`
 * once the model is gone (it could not be loaded, or its engine died, and nothing took its place), or
 * when it failed on a question and what it was to write is not there.
 */
export function modelThatMustAnswer(line: string): Required<Pick<WorkerTaskModelOverride, "onAnswer" | "mustStop">> {
	let failed = false;
	let gone = false;
	return {
		onAnswer: (how) => {
			gone = how === "gone";
			failed ||= how !== "answered";
		},
		mustStop: (nothingWritten = false) => (gone || (failed && nothingWritten) ? new Error(line) : null),
	};
}

/**
 * A workflow's clip ideas or captions that are asked for what the step gives back, and for nothing else: this
 * site pays its own AI key for each question of a paid run, and without a key the model on the machine writes,
 * which takes minutes for each on a processor.
 */
export function onlyWhatIsAsked(use: OwnKeyUse, workflow: boolean): boolean {
	const key = jobKeyFor(use);
	return workflow && (!key || key.house === true);
}

/**
 * The failure a HighLevel workflow's job doing this kind of work here must end with, or null. For
 * code that catches a failed prompt and goes on with a stand-in: it throws this instead.
 * `nothingWritten`: the work is over, and what the model was to write is not there.
 */
export function workflowWriterFailed(use: OwnKeyUse & TaskCategory, nothingWritten = false): Error | null {
	return workflowKeyFailed(use) ?? getWorkerTaskModel(use)?.mustStop?.(nothingWritten) ?? null;
}
