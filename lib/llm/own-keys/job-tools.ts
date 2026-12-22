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

import { signWorkflowStamp, verifyWorkflowStamp } from "@/lib/fleet/workflow-stamp";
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
 * AI key: which
 * connection answers it. A reference only, never the key. Such a job is never
 * offered to a tab. Since 2026-12-17 it waits for one of our boxes, whose page
 * runs it with that key's one-job pass (lib/llm/own-keys/job-pass.ts); with no
 * pass, or when the key fails, it fails: no model on the machine answers it (W2).
 */
export const WORKFLOW_KEY_ARG = "__workflowKey";

export type WorkflowKeyRef = { scope: "company" | "location"; id: string; provider: "anthropic" | "openai" | "gemini" };

/**
 * The workflow key a job names, when its stamp was signed here for the job's
 * own user (lib/fleet/workflow-stamp.ts). A stamp anyone typed counts as none.
 */
export function workflowKeyRef(args: Record<string, unknown> | null | undefined, userId: string | null | undefined): WorkflowKeyRef | null {
	const f = verifyWorkflowStamp("key", args?.[WORKFLOW_KEY_ARG], ["scope", "id", "provider"], userId);
	if (!f) return null;
	if (f.scope !== "company" && f.scope !== "location") return null;
	if (f.provider !== "anthropic" && f.provider !== "openai" && f.provider !== "gemini") return null;
	return { scope: f.scope, id: f.id, provider: f.provider };
}

/** The job carries a workflow key marker at all, signed or not: only that key answers it, never the user's own key or a machine's model. */
export function hasWorkflowKeyArg(args: Record<string, unknown> | null | undefined): boolean {
	return args?.[WORKFLOW_KEY_ARG] !== undefined;
}

/** The arguments that queue a writing job on a scope's key; null without a workflow secret. */
export function workflowKeyArgs(ref: WorkflowKeyRef, userId: string): Record<string, unknown> | null {
	const stamp = signWorkflowStamp("key", { scope: ref.scope, id: ref.id, provider: ref.provider }, userId);
	return stamp ? { [WORKFLOW_KEY_ARG]: stamp, __workerOnly: true } : null;
}

/** Why a workflow job's own key stopped answering: the job fails with this, it never goes to a box. */
export function workflowKeyNote(code: string, label: string): string {
	if (code === "key_refused") return `The ${label} key connected for HighLevel workflows was not accepted. Connect it again in Action Editor's HighLevel settings.`;
	if (code === "no_key") return `The ${label} key connected for HighLevel workflows was removed.`;
	if (code === "rate_limited") return `The ${label} key connected for HighLevel workflows reached its limit.`;
	return `The ${label} key connected for HighLevel workflows did not answer.`;
}
