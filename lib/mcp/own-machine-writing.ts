/**
 * Clip ideas and social copy for a person whose only machine is their own (a site with no cloud
 * worker): one rule for a job that was called (relay.ts) and for one queued straight into the table,
 * such as the post text after a render or an Auto run's ideas (lib/pipeline/agent).
 *
 * Their own AI key answers when they have one, on that machine's page. Without a key that page
 * answers with its own model (lib/fleet/own-machine-language.ts).
 *
 * With no machine at all, and no tab that can write, nothing ever comes for the job: a call is
 * refused with what to do ({@link nothingCanWrite}), and a row is written as ended with the reason
 * ({@link writingJobRow}). Both used to wait an hour, and their second try another.
 */

import { readyBrowserEditor } from "@/lib/fleet/browser-editor-replica";
import { machinesStillThere } from "@/lib/fleet/job-offer";
import { hasOwnCloud, holdForOwnCloud } from "@/lib/fleet/own-cloud";
import { NOTHING_CAN_WRITE, OWN_MACHINE_LANGUAGE_ARG, OWN_MACHINE_LANGUAGE_TOOLS } from "@/lib/fleet/own-machine-language";
import { loadMachinesFor } from "@/lib/fleet/registry";
import { hasWorkflowMachineArg } from "@/lib/fleet/workflow-stamp";
import { ownKeyAnswersTool } from "@/lib/llm/own-keys/job-gate";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { parseLanguagePreference, routeLanguageToBrowser } from "@/lib/mcp/language-route";
import { onlineDeviceCapabilities } from "@/lib/mcp/online-devices";
import type { SupabaseService } from "@/lib/mcp/types";
import { browserAiPreferenceField } from "@/lib/mcp/vision-tab-route";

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

/** An open tab of the person's that can write it, by the rule of a called job (relay.ts browserLanguageRoute). */
async function openTabWrites(supabase: SupabaseService, userId: string, tool: string, args: Record<string, unknown>): Promise<boolean> {
	if (hasWorkflowKeyArg(args)) return false;
	const [devices, preference, ownKey] = await Promise.all([
		onlineDeviceCapabilities(supabase as never, userId),
		browserAiPreferenceField(supabase as never, userId, "languageInBrowser"),
		ownKeyAnswersTool(supabase, userId, tool).catch(() => false),
	]);
	return routeLanguageToBrowser({ tool, devices, preference: parseLanguagePreference(preference), boxLive: false, ownKey }).browser;
}

/** What a refused call hears: the reason, and that an AI app can write it itself. */
export function noWriterMessage(tool: string): string {
	const itself =
		tool === "clip_generate_ideas"
			? "An AI app can also pick the clips itself and save them with clip_add_idea."
			: "An AI app can also write the title, description and hashtags itself and save them with queue_set_social_meta.";
	return `${NOTHING_CAN_WRITE} ${itself} Nothing was started.`;
}

/**
 * Nobody would come for a job that no open tab took: this site has no cloud worker, no editor
 * machine that serves this person is up, and they have none of their own to wake. A HighLevel
 * workflow's job has its scope's own machine. A failed read answers false: the job waits.
 */
export async function nothingCanWrite(
	supabase: SupabaseService,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<boolean> {
	if (!OWN_MACHINE_LANGUAGE_TOOLS.includes(tool) || isContainerFallbackEnabled()) return false;
	if (hasWorkflowKeyArg(args) || hasWorkflowMachineArg(args)) return false;
	try {
		const [own, machines] = await Promise.all([hasOwnCloud(supabase, userId), loadMachinesFor(supabase, userId)]);
		if (own) return false;
		const pick = (up: typeof machines) => readyBrowserEditor(up, Date.now());
		return pick(await machinesStillThere(supabase, machines, pick)) === null;
	} catch {
		return false;
	}
}

/**
 * The args of a row that is queued without a call: held for the person's own machine, which is woken
 * for it, else left to an open tab of theirs that can write it (`__workerOnly` keeps every tab off).
 * Unchanged where this site has a cloud worker, or nothing of theirs can write: the row then waits
 * for whichever machine may take it, as it always did.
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
	if (held) return held.args;
	if (args.__workerOnly !== true || !(await openTabWrites(supabase, userId, tool, args).catch(() => false))) return args;
	const { __workerOnly: _machineOnly, ...open } = args;
	return open;
}

/** What a row queued without a call is inserted with. */
export interface WritingJobRow {
	args: Record<string, unknown>;
	status: "pending" | "error";
	error?: string;
	updated_at?: string;
	finished_at?: string;
}

/**
 * The same row with its status: waiting, or already ended where nothing can write it, so the video
 * is in review with a reason beside it and the run it belongs to goes on.
 */
export async function writingJobRow(
	supabase: SupabaseService,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<WritingJobRow> {
	const placed = await ownMachineWritingArgs(supabase, userId, tool, args);
	// Other args: held for their machine, or open to their tab.
	if (placed !== args || !(await nothingCanWrite(supabase, userId, tool, args))) return { args: placed, status: "pending" };
	const now = new Date().toISOString();
	return { args, status: "error", error: NOTHING_CAN_WRITE, updated_at: now, finished_at: now };
}
