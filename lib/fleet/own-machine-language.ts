/**
 * Clip ideas and social copy on a person's own cloud machine with no AI key of their own.
 *
 * These two run whole in an editor page (workers/ai-image-video/src/page-language-job.mjs).
 * Our boxes answer them with the 9B; a person's own key answers them on any page
 * (lib/fleet/scheduler.ts keyedPageLanguageJob). With neither, and nowhere else to run (this
 * site has no cloud worker and no tab of theirs holds a big enough model), the job goes to the
 * person's own machine, which answers its page with the Qwen 3.5 4B on the processor
 * (workers/ai-image-video/src/machine-llm.mjs, about 2.7 GB; the page loads the model itself where
 * that cannot run). The 0.6B a CPU machine keeps loaded is under the floor for this writing
 * (SOCIAL_BROWSER_MIN_BILLION), so it is never used for it. A processor is slow at this: the
 * job is given hours, not minutes.
 *
 * A HighLevel workflow's step without an AI key is written the same way, on the machine of its agency
 * or location or, in a paid run, on this site's own (integrations/highlevel-workflows/actions.ts):
 * the job then carries that machine's stamp (./workflow-stamp.ts) too, no person's key ever answers
 * it, a page that keeps a model on its graphics card writes with that one, and the job ends when no
 * model answers (lib/llm/workflow-writer.ts).
 *
 * director_ask is not here: the box's controller steps it against a 9B, and no page runs it.
 */

/** Set on the job by lib/mcp/relay.ts, and by a workflow's step without a key (integrations/highlevel-workflows/actions.ts). */
export const OWN_MACHINE_LANGUAGE_ARG = "__ownMachineLanguage";

/** The model that answers such a job (a catalog id, wllama). */
export const OWN_MACHINE_LANGUAGE_MODEL = "qwen3.5-4b";

export const OWN_MACHINE_LANGUAGE_TOOLS: readonly string[] = ["clip_generate_ideas", "generate_social_meta"];

/** Why a text was refused or left unwritten where neither a machine nor a tab can do it (lib/mcp/own-machine-writing.ts); lib/i18n/use-work-labels.ts translates it. */
export const NOTHING_CAN_WRITE =
	"Nothing that can write this is on. Open Action Editor in a browser tab on a computer, with your AI key or a writing model loaded there, or connect a machine of your own (Settings → My GPU), and run it again.";

/** The job is clip ideas or social copy sent to the person's own machine to answer with its own model. */
export function isOwnMachineLanguageJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return typeof tool === "string" && OWN_MACHINE_LANGUAGE_TOOLS.includes(tool) && args?.[OWN_MACHINE_LANGUAGE_ARG] === true;
}
