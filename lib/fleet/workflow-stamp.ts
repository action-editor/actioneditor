/**
 * Signed stamps on jobs a HighLevel workflow started on an agency's or a
 * location's own backend.
 *
 * A signed-in person can send any `__` argument with a tool call
 * (lib/mcp/invoke-core.ts passes them through), so a stamp that names whose
 * key answers a job, or which workflow machine may take it, is only believed
 * when its signature holds: made by this server with the workflow secret
 * (GHL_WORKFLOW_ACTION_SECRET), for the job's own user, before it expires.
 * A stamp that does not verify counts as no stamp.
 *
 * No I/O and no Node API (lib/fleet/hmac-sha256.ts): the scheduler and the
 * ownership rules call it, and a client page bundles those through the registry.
 * Only the server has the secret, so anywhere else every stamp counts as none.
 */

import { base64url, equalInConstantTime, hmacSha256 } from "./hmac-sha256";

/** Set on a job a workflow queued for the scope's own Space: which machine may take it. */
export const WORKFLOW_MACHINE_ARG = "__workflowMachine";

/** A stamp is good this long after the action queued the job. */
export const WORKFLOW_STAMP_TTL_MS = 24 * 60 * 60_000;

/** Every workflow machine's id starts with this; no other machine's does. */
export const WORKFLOW_MACHINE_PREFIX = "wf-";

type Env = Record<string, string | undefined>;
type Kind = "key" | "machine";

function secretOf(env: Env): string | null {
	const s = env.GHL_WORKFLOW_ACTION_SECRET?.trim();
	return s ? s : null;
}

function body(kind: Kind, fields: Record<string, string>, user: string, exp: number): string {
	const parts = Object.keys(fields)
		.sort()
		.map((k) => `${k}=${fields[k]}`);
	return `ae-workflow-stamp:${kind}:${parts.join("&")}&user=${user}&exp=${exp}`;
}

function mac(secret: string, text: string): string {
	return base64url(hmacSha256(secret, text));
}

/** A stamp for `fields`, bound to the job's user; null when this site has no workflow secret. */
export function signWorkflowStamp<T extends Record<string, string>>(
	kind: Kind,
	fields: T,
	userId: string,
	now = Date.now(),
	env: Env = process.env,
): (T & { user: string; exp: number; sig: string }) | null {
	const secret = secretOf(env);
	if (!secret || !userId) return null;
	const exp = now + WORKFLOW_STAMP_TTL_MS;
	return { ...fields, user: userId, exp, sig: mac(secret, body(kind, fields, userId, exp)) };
}

/** The stamp's fields when it was made here for this user and has not expired; else null. */
export function verifyWorkflowStamp(
	kind: Kind,
	raw: unknown,
	names: readonly string[],
	userId: string | null | undefined,
	now = Date.now(),
	env: Env = process.env,
): Record<string, string> | null {
	const secret = secretOf(env);
	if (!secret || !userId || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (r.user !== userId || typeof r.sig !== "string" || typeof r.exp !== "number") return null;
	if (!Number.isFinite(r.exp) || r.exp < now) return null;
	const fields: Record<string, string> = {};
	for (const name of names) {
		if (typeof r[name] !== "string" || !r[name]) return null;
		fields[name] = r[name] as string;
	}
	if (!equalInConstantTime(mac(secret, body(kind, fields, userId, r.exp)), r.sig)) return null;
	return fields;
}

/** The machine id of a scope's workflow Space (`wf-hfspace-c-<company>` / `wf-hfspace-l-<location>`). */
export function workflowMachineId(scope: "company" | "location", id: string): string {
	const safe = id.replace(/[^A-Za-z0-9_-]/g, "");
	return `${WORKFLOW_MACHINE_PREFIX}hfspace-${scope === "company" ? "c" : "l"}-${safe}`;
}

/** Where a scope's Clore or SaladCloud machines run: the editor image (voice, renders, transcription) or the AI media image. */
export type WorkflowPoolProvider = "clore" | "salad";
export type WorkflowPoolFamily = "editor" | "media";

/**
 * A scope's pool of rented machines on Clore or SaladCloud (`wf-clore-c-<company>-editor`). A stamp names
 * the pool; each of its machines is `<pool>-<suffix>`, and any of them may take the job.
 */
export function workflowPoolId(provider: WorkflowPoolProvider, family: WorkflowPoolFamily, scope: "company" | "location", id: string): string {
	const safe = id.replace(/[^A-Za-z0-9_]/g, "");
	return `${WORKFLOW_MACHINE_PREFIX}${provider}-${scope === "company" ? "c" : "l"}-${safe}-${family}`;
}

const POOL_RE = /^wf-(clore|salad)-[cl]-[A-Za-z0-9_]+-(editor|media)$/;

export function isWorkflowPoolId(id: string | null | undefined): boolean {
	return typeof id === "string" && POOL_RE.test(id);
}

/** Whether a machine is the stamp's target: the very machine, or one of the pool it names. */
export function machineInWorkflowTarget(instanceId: string, target: string | null | undefined): boolean {
	if (!target) return false;
	return instanceId === target || (isWorkflowPoolId(target) && instanceId.startsWith(`${target}-`));
}

export function isWorkflowMachineId(instanceId: string | null | undefined): boolean {
	return typeof instanceId === "string" && instanceId.startsWith(WORKFLOW_MACHINE_PREFIX);
}

/** The workflow machine a job was queued for, when its stamp verifies for the job's user. */
export function workflowMachineOf(
	args: unknown,
	userId: string | null | undefined,
	now = Date.now(),
	env: Env = process.env,
): string | null {
	if (!args || typeof args !== "object") return null;
	const raw = (args as Record<string, unknown>)[WORKFLOW_MACHINE_ARG];
	if (raw === undefined) return null;
	const fields = verifyWorkflowStamp("machine", raw, ["instance"], userId, now, env);
	return fields && isWorkflowMachineId(fields.instance) ? fields.instance : null;
}

/**
 * The arguments that queue a job for a scope's workflow machine (or pool) only; null without a workflow
 * secret. A pool is not a machine, so its jobs are not pinned: every claim path checks the stamp.
 */
export function workflowMachineArgs(
	instanceId: string,
	userId: string,
	now = Date.now(),
	env: Env = process.env,
): Record<string, unknown> | null {
	const stamp = signWorkflowStamp("machine", { instance: instanceId }, userId, now, env);
	if (!stamp) return null;
	return isWorkflowPoolId(instanceId)
		? { [WORKFLOW_MACHINE_ARG]: stamp, __workerOnly: true }
		: { [WORKFLOW_MACHINE_ARG]: stamp, __instanceId: instanceId, __workerOnly: true };
}

/**
 * Whether this machine may be handed a job, as far as workflow stamps go: a job
 * stamped for a workflow machine goes to that machine only; any other job is
 * not this rule's business (true). A workflow machine takes only jobs stamped for it.
 */
export function workflowJobAllowed(
	machine: { instanceId: string },
	args: unknown,
	userId: string | null | undefined,
	now = Date.now(),
	env: Env = process.env,
): boolean {
	const target = workflowMachineOf(args, userId, now, env);
	if (target) return machineInWorkflowTarget(machine.instanceId, target);
	return !isWorkflowMachineId(machine.instanceId);
}
