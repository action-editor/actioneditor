/**
 * Queued language jobs a person's own AI key can answer: the names the fleet
 * gate, the relay and the one-job pass read.
 *
 * Clip ideas and social captions can be queued (`mcp_jobs`). They run whole in
 * a browser page. When the account that owns the job row chose a key for that
 * kind of work, the page sends each prompt through a one-job pass
 * (./job-pass.ts) and the key answers; nothing runs on the server.
 *
 * Pure: no key, no database. The marks here hold a reference, never a key
 * and nothing made from one, so they are safe on a row a box reads.
 */

import { isHouseMachineId, isHouseScope, signWorkflowStamp, verifyWorkflowStamp, WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import { publicSite } from "@/lib/site/public-site";
import type { OwnKeyUse } from "./uses";

/** The queued tools a key can answer, and the kind of work each is. */
const JOB_USES: Readonly<Record<string, OwnKeyUse>> = {
	clip_generate_ideas: "clipping",
	generate_social_meta: "contentWriting",
};

export const OWN_KEY_JOB_TOOLS: readonly string[] = Object.keys(JOB_USES);
/** The kinds of work a queued job can be, by tool. */
export const OWN_KEY_JOB_USES: Readonly<Record<string, OwnKeyUse>> = JOB_USES;

/** The kind of work a queued tool is, or null for a tool no key answers. */
export function ownKeyUseForTool(tool: string | null | undefined): OwnKeyUse | null {
	return (tool && Object.hasOwn(JOB_USES, tool) ? JOB_USES[tool] : null) ?? null;
}

/**
 * Set on a job a HighLevel workflow queued for an agency's or a location's own
 * AI key, or for this site's own (a paid run): which connection answers it. A
 * reference only, never the key. Such a job is never offered to a tab, to a
 * machine that is not for workflows or to the linked person's own cloud machine:
 * it runs only on the machine its `__workflowMachine` stamp names
 * (lib/fleet/workflow-stamp.ts), the agency's or the location's own or, for a paid
 * run, one of this site's machines for paid runs. That machine's page runs it
 * with the key's one-job pass (lib/llm/own-keys/job-pass.ts). Without that
 * machine stamp it is refused when queued (WORKFLOW_WRITING_NEEDS_MACHINE); with
 * no pass, or when the key fails, it fails: no model on the machine answers it (W2).
 */
export const WORKFLOW_KEY_ARG = "__workflowKey";

/** What a workflow's writing job is told when it names a key but no machine of the scope's own. */
export const WORKFLOW_WRITING_NEEDS_MACHINE =
	"This workflow's writing needs a machine of the agency's or location's own (Hugging Face, Clore or SaladCloud) connected for HighLevel workflows; nothing was run.";

export type WorkflowKeyRef = {
	scope: "company" | "location";
	id: string;
	provider: "anthropic" | "openai" | "gemini";
	/** This site's own key (isHouseKeyRef), and only it: the paid run's row in paid_runs, where every question is counted. */
	charge?: string;
	/** The same: how that run is sold (lib/site/paid-ways.ts), when it is no HighLevel step. A job's stamp never says so. */
	way?: string;
};

/** Whether a reference is to this site's own AI key, for a paid run, and not to an agency's or a location's. */
export function isHouseKeyRef(ref: Pick<WorkflowKeyRef, "scope" | "id">): boolean {
	return isHouseScope(ref);
}

/**
 * The workflow key a job names, when its stamp was signed here for the job's
 * own user (lib/fleet/workflow-stamp.ts). A stamp anyone typed counts as none, and so does one for
 * this site's own key that names no paid run.
 */
export function workflowKeyRef(args: Record<string, unknown> | null | undefined, userId: string | null | undefined): WorkflowKeyRef | null {
	const raw = args?.[WORKFLOW_KEY_ARG];
	const paid = !!raw && typeof raw === "object" && "charge" in raw;
	const f = verifyWorkflowStamp("key", raw, ["scope", "id", "provider", ...(paid ? ["charge"] : [])], userId);
	if (!f) return null;
	if (f.scope !== "company" && f.scope !== "location") return null;
	if (f.provider !== "anthropic" && f.provider !== "openai" && f.provider !== "gemini") return null;
	const ref: WorkflowKeyRef = { scope: f.scope, id: f.id, provider: f.provider, ...(paid ? { charge: f.charge } : {}) };
	return isHouseKeyRef(ref) === paid ? ref : null;
}

/** The job carries a workflow key marker at all, signed or not: only that key answers it, never the user's own key or a machine's model. */
export function hasWorkflowKeyArg(args: Record<string, unknown> | null | undefined): boolean {
	return args?.[WORKFLOW_KEY_ARG] !== undefined;
}

/** The arguments that queue a writing job on a scope's key; null without a workflow secret. */
export function workflowKeyArgs(ref: WorkflowKeyRef, userId: string): Record<string, unknown> | null {
	const stamp = signWorkflowStamp("key", { scope: ref.scope, id: ref.id, provider: ref.provider, ...(ref.charge ? { charge: ref.charge } : {}) }, userId);
	return stamp ? { [WORKFLOW_KEY_ARG]: stamp, __workerOnly: true } : null;
}

/** What a paid run's clip ideas or captions end with when nothing of this site's could write them: its AI key, or the model on its machine. */
export function houseAiNote(site: string = publicSite().name): string {
	return `${site}'s AI could not be used. Nothing was charged.`;
}

/** The same on a machine of the location's or its agency's, which nobody pays this site for. */
const OWN_MODEL_FAILED = "The language model on the machine this step ran on could not be used, so nothing was written. Run the step again, or give it an AI key.";

/** What a workflow's clip ideas or captions without an AI key end with when the model on the machine could not write them. */
export function machineWriterNote(args: Record<string, unknown> | null | undefined): string {
	// Read as it is: a page cannot check a stamp, and this only picks the words.
	const stamp = args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | null | undefined;
	return typeof stamp?.instance === "string" && isHouseMachineId(stamp.instance) ? houseAiNote() : OWN_MODEL_FAILED;
}

/** The end of a failed job's error, when this site's own AI had taken all one paid run may ask it. */
const HOUSE_LIMIT = "'s AI reached its limit. Nothing was charged.";

/**
 * Why a workflow job's own key stopped answering: the job fails with this, it never goes to a box.
 * `label` names the key's provider ("Claude"); null when the key is this site's own (a paid run):
 * there is nothing for the person to connect, and a run that fails is not charged. `site` is this site's
 * name; only a page knows it without being told, so a server passes it.
 */
export function workflowKeyNote(code: string, label: string | null, site: string = publicSite().name): string {
	if (label === null) return `${site}${code === "rate_limited" ? HOUSE_LIMIT : "'s AI did not answer. Nothing was charged."}`;
	if (code === "key_refused") return `The ${label} key connected for HighLevel workflows was not accepted. Connect it again in ${site}'s HighLevel settings.`;
	if (code === "no_key") return `The ${label} key connected for HighLevel workflows was removed.`;
	if (code === "rate_limited") return `The ${label} key connected for HighLevel workflows reached its limit.`;
	return `The ${label} key connected for HighLevel workflows did not answer.`;
}

/**
 * A failed job's error is one of the "reached its limit" lines above: the step that waited on the job
 * takes Limit reached, not Failed (integrations/highlevel-workflows/resume.ts). A job row keeps
 * its error as text, so the line itself is what is read.
 */
export function isWorkflowKeyLimitNote(error: string | null | undefined): boolean {
	return typeof error === "string" && (/ key connected for HighLevel workflows reached its limit\.\s*$/.test(error) || error.trimEnd().endsWith(HOUSE_LIMIT));
}
