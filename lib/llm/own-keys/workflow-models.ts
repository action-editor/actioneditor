/**
 * Which model an agency's or a location's AI key writes with, job by job, for HighLevel workflows
 * (integrations/highlevel-workflows). Each connected provider keeps its own choice per job in the
 * connection's details, as `model:<job>`; a job with no choice uses the model picked when the key
 * was connected (`model`): Claude's newest Opus, or another provider's first listed model (default-model.ts).
 *
 * Pure and browser-safe: the settings page and the server read the same keys.
 */

/** The kinds of work a workflow asks a key for. */
export const WORKFLOW_KEY_JOBS = ["clipping", "contentWriting", "translation"] as const;
export type WorkflowKeyJob = (typeof WORKFLOW_KEY_JOBS)[number];

/** Where the model picked when the key was connected is kept. */
export const DEFAULT_MODEL_DETAIL = "model";

export function isWorkflowKeyJob(value: unknown): value is WorkflowKeyJob {
	return typeof value === "string" && (WORKFLOW_KEY_JOBS as readonly string[]).includes(value);
}

/** The details key that keeps a job's model. */
export function workflowModelDetail(job: WorkflowKeyJob): string {
	return `model:${job}`;
}

/** The model chosen for this job, or null when it uses the default. */
export function chosenWorkflowModel(details: Record<string, string> | null | undefined, job: WorkflowKeyJob): string | null {
	const v = details?.[workflowModelDetail(job)];
	return typeof v === "string" && v ? v : null;
}

/** The model a job runs on: its own choice, else the default; "" when neither is known. */
export function workflowJobModel(details: Record<string, string> | null | undefined, job: WorkflowKeyJob): string {
	return chosenWorkflowModel(details, job) ?? (typeof details?.[DEFAULT_MODEL_DETAIL] === "string" ? details[DEFAULT_MODEL_DETAIL] : "");
}

/** A model id as a person may send it, or null when it cannot be one. */
export function cleanModelId(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const id = raw.trim();
	return id && id.length <= 200 && /^[A-Za-z0-9._:/@-]+$/.test(id) ? id : null;
}

/** What a scope's key spent on workflows over the last 30 days, as provider_usage recorded it. `atLeast`: there were more calls than were summed. */
export interface WorkflowKeyUsage {
	calls: number;
	inputTokens: number;
	outputTokens: number;
	atLeast?: true;
}

/** provider_usage.billed_to for a call a workflow made on a scope's key. */
export function workflowBilledTo(scope: "company" | "location", id: string): string {
	return `workflow:${scope}:${id}`;
}
