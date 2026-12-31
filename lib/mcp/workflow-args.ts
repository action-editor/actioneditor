/**
 * The signed stamps of a HighLevel workflow step in a call's or a job's arguments:
 * `__workflowMachine` and `__workflowSave` (lib/fleet/workflow-stamp.ts) and `__workflowKey`
 * (lib/llm/own-keys/job-tools.ts).
 *
 * A stamp says which machine runs a job, which AI key writes for it and where its files go. It
 * verifies for a day on any call of the user it names, so one copied from a job would put that
 * machine and that key behind whatever call carried it. Only this server sets one, on the calls a
 * workflow step makes in-process (integrations/highlevel-workflows). A call that comes in through a
 * route, or that was saved to run later, never has one of its own: it is dropped here. The follow-up
 * jobs a machine adds under a job it holds have that job's own.
 *
 * Pure: no I/O and no Node API.
 */

/** What the name of every stamp starts with. */
const WORKFLOW_ARG_PREFIX = "__workflow";

/**
 * `value` without its `__workflow…` keys, at any depth: a call can carry another call's arguments
 * (scheduled_call, tool_server_call). The same value when it has none.
 */
export function withoutWorkflowStamps<T>(value: T): T {
	if (Array.isArray(value)) {
		const items = value.map((item) => withoutWorkflowStamps(item));
		return items.some((item, i) => item !== value[i]) ? (items as T) : value;
	}
	if (!value || typeof value !== "object") return value;
	const entries = Object.entries(value);
	const kept = entries.filter(([key]) => !key.startsWith(WORKFLOW_ARG_PREFIX)).map(([key, inner]) => [key, withoutWorkflowStamps(inner)] as const);
	if (kept.length === entries.length && kept.every(([, inner], i) => inner === entries[i][1])) return value;
	// fromEntries, not assignment: a key named `__proto__` in a request stays a plain key.
	return Object.fromEntries(kept) as T;
}

/** The `__workflow…` keys of a job's arguments, for the follow-up jobs a machine adds under it (app/api/worker/jobs). */
export function workflowStampsOf(args: unknown): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return {};
	return Object.fromEntries(Object.entries(args).filter(([key]) => key.startsWith(WORKFLOW_ARG_PREFIX)));
}

/** Whether a job's arguments carry a workflow stamp of any kind, signed or not. */
export function hasWorkflowStamp(args: unknown): boolean {
	return !!args && typeof args === "object" && Object.keys(args).some((key) => key.startsWith(WORKFLOW_ARG_PREFIX));
}
