/**
 * Clip ideas and social copy for a person whose only machine is their own (a site with no cloud
 * worker): one rule for a job that was called (relay.ts) and for one queued straight into the table,
 * such as the post text after a render or an Auto run's ideas (lib/pipeline/agent).
 *
 * Their own AI key answers when they have one, on that machine's page. Without a key that page
 * answers with its own model (lib/fleet/own-machine-language.ts).
 */

import { hasOwnCloud, holdForOwnCloud } from "@/lib/fleet/own-cloud";
import { OWN_MACHINE_LANGUAGE_ARG, OWN_MACHINE_LANGUAGE_TOOLS } from "@/lib/fleet/own-machine-language";
import { ownKeyAnswersTool } from "@/lib/llm/own-keys/job-gate";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import type { SupabaseService } from "@/lib/mcp/types";

/** No cloud worker on this site and no key for the job, but the person has a machine: its own model answers. */
export async function ownMachineModelAnswers(
	supabase: SupabaseService,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<boolean> {
	return (
		OWN_MACHINE_LANGUAGE_TOOLS.includes(tool) &&
		!isContainerFallbackEnabled() &&
		!hasWorkflowKeyArg(args) &&
		!(await ownKeyAnswersTool(supabase, userId, tool).catch(() => false)) &&
		(await hasOwnCloud(supabase, userId).catch(() => false))
	);
}

/**
 * The args of a row that is queued without a call: held for the person's own machine, which is woken
 * for it. Unchanged where this site has a cloud worker, or the person has no machine: the row then
 * waits for whichever machine may take it, as it always did.
 */
export async function ownMachineWritingArgs(
	supabase: SupabaseService,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	if (!OWN_MACHINE_LANGUAGE_TOOLS.includes(tool) || isContainerFallbackEnabled()) return args;
	const ownModel = await ownMachineModelAnswers(supabase, userId, tool, args);
	const held = await holdForOwnCloud(supabase as never, {
		userId,
		tool,
		args: ownModel ? { ...args, [OWN_MACHINE_LANGUAGE_ARG]: true, __workerOnly: true } : args,
	}).catch(() => null);
	return held?.args ?? args;
}
