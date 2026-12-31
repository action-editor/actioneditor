/**
 * A translation that a machine's own loop makes, as a queued job
 * (workers/ai-image-video/src/translate-box.mjs): the text of a paid HighLevel step in every language
 * it asks for, by the translation models of this site's own machine.
 *
 * Every other translation is no job of a machine's: a person's tab makes it, or a machine answers one
 * call (lib/translate/on-fleet.ts). So a waiting `translate` row is a machine's only when it carries a
 * HighLevel workflow's machine stamp (lib/fleet/workflow-stamp.ts).
 *
 * No I/O: the scheduler, the lanes and the client's bundle load it.
 */

import { hasWorkflowMachineArg } from "./workflow-stamp";

export const TRANSLATE_TOOL = "translate";

/**
 * The languages of such a job, beside the arguments of the tool it is asked through, which itself translates into one
 * language a call (lib/mcp/tools/ai-models.ts).
 */
export const TRANSLATE_LANGUAGES_ARG = "__languages";

/** What the machine is given: `text`, `source` and `languages` (translate-box.mjs runTranslateJob), and the job's own marks. */
export function machineTranslateArgs(args: Record<string, unknown>): Record<string, unknown> {
	const { [TRANSLATE_LANGUAGES_ARG]: languages, target: _one, ...job } = args;
	return { ...job, languages };
}

export function isMachineTranslateJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return tool === TRANSLATE_TOOL && hasWorkflowMachineArg(args);
}
