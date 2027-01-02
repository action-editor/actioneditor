/**
 * Signed stamps on jobs a HighLevel workflow started on an agency's or a
 * location's own backend, or on this site's own for a paid run (WORKFLOW_HOUSE).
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

/** On the job of a paid run: the run's row (paid_runs). Not signed: no call from outside can bring it (lib/mcp/workflow-args.ts), and it lets nobody do anything. */
export const WORKFLOW_RUN_ARG = "__workflowRun";
/** On such a job: this site's accounts that could not run it (lib/site/paid-accounts.ts accountRef), so that it is not sent back to one. */
export const WORKFLOW_TRIED_ARG = "__workflowTried";
/** On the call with which a step lets out a video it added itself (post_video with a link): nobody decided on that video. Not signed either. */
export const WORKFLOW_POST_ARG = "__workflowPost";

/** A stamp is good this long after the action queued the job. */
export const WORKFLOW_STAMP_TTL_MS = 24 * 60 * 60_000;

/** Every workflow machine's id starts with this; no other machine's does. */
export const WORKFLOW_MACHINE_PREFIX = "wf-";

type Env = Record<string, string | undefined>;
type Kind = "key" | "machine" | "save";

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

/**
 * An agency or a location may keep several keys at one provider: its default, and named ones a step
 * chooses. A named key travels as part of the scope's id, `<company or location id>~<key id>`, so a
 * stamp, a sealed secret, a usage record and a machine id all say which key without a field of their
 * own. HighLevel's ids are letters and digits, never "~".
 */
export function keyedScopeId(id: string, keyId?: string | null): string {
	return keyId ? `${id}~${keyId}` : id;
}

/** The scope's own id and the named key in it ("" for the scope's default key). */
export function splitKeyedScopeId(id: string): { id: string; keyId: string } {
	const at = id.indexOf("~");
	return at < 0 ? { id, keyId: "" } : { id: id.slice(0, at), keyId: id.slice(at + 1) };
}

/**
 * The company id this site's own connections for paid workflow runs are kept under
 * (integrations/highlevel-workflows/paid.ts). HighLevel's ids are 20 letters and digits: none is this.
 */
export const WORKFLOW_HOUSE = "house";

/** Whether these are this site's own connections: all of them, or the one of a further account (lib/site/paid-accounts.ts) in the id. */
export function isHouseScope(scope: { scope: string; id: string }): boolean {
	return scope.scope === "company" && splitKeyedScopeId(scope.id).id === WORKFLOW_HOUSE;
}

const HOUSE_MACHINE_RE = new RegExp(`^${WORKFLOW_MACHINE_PREFIX}(?:hfspace-c-${WORKFLOW_HOUSE}(?:-k[a-z0-9]+)?|(?:clore|salad)-c-${WORKFLOW_HOUSE}(?:_[a-z0-9]+)?-(?:editor|media)(?:-[A-Za-z0-9]+)?)$`);

/** Whether a machine, or the pool a stamp names, is one of this site's own for paid workflow runs. */
export function isHouseMachineId(id: string | null | undefined): boolean {
	return typeof id === "string" && HOUSE_MACHINE_RE.test(id);
}

/** How the machine id of every workflow Space starts. */
export const WORKFLOW_SPACE_PREFIX = `${WORKFLOW_MACHINE_PREFIX}hfspace-`;

/** The machine id of a scope's workflow Space (`wf-hfspace-c-<company>` / `wf-hfspace-l-<location>`, a named key's with `-k<key id>`). */
export function workflowMachineId(scope: "company" | "location", id: string): string {
	const own = splitKeyedScopeId(id);
	const safe = own.id.replace(/[^A-Za-z0-9_-]/g, "");
	return `${WORKFLOW_SPACE_PREFIX}${scope === "company" ? "c" : "l"}-${safe}${own.keyId ? `-k${own.keyId}` : ""}`;
}

/** Where a scope's Clore or SaladCloud machines run: the editor image (voice, renders, transcription) or the AI media image. */
export type WorkflowPoolProvider = "clore" | "salad";
export type WorkflowPoolFamily = "editor" | "media";

/**
 * A scope's pool of rented machines on Clore or SaladCloud (`wf-clore-c-<company>-editor`, a further account's with
 * `_<key id>` after the company). A stamp names the pool; each of its machines is `<pool>-<suffix>`, and any of them
 * may take the job.
 */
export function workflowPoolId(provider: WorkflowPoolProvider, family: WorkflowPoolFamily, scope: "company" | "location", id: string): string {
	const own = splitKeyedScopeId(id);
	const safe = own.id.replace(/[^A-Za-z0-9_]/g, "");
	return `${WORKFLOW_MACHINE_PREFIX}${provider}-${scope === "company" ? "c" : "l"}-${safe}${own.keyId ? `_${own.keyId}` : ""}-${family}`;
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
	// A stamp that no longer verifies (24 h passed, the secret changed, someone typed it) is still a
	// workflow job: no machine takes it, least of all one of this site's. It fails where it waits.
	if (hasWorkflowMachineArg(args)) return false;
	return !isWorkflowMachineId(machine.instanceId);
}

/** The job carries a workflow machine marker at all, signed or not: only that scope's machine may run it. */
export function hasWorkflowMachineArg(args: unknown): boolean {
	return !!args && typeof args === "object" && (args as Record<string, unknown>)[WORKFLOW_MACHINE_ARG] !== undefined;
}

/** The marker names a workflow's Space. Signed or not, so it only says how the job is done there, never that a machine may do it. */
export function namesWorkflowSpace(args: unknown): boolean {
	const stamp = hasWorkflowMachineArg(args) ? (args as Record<string, { instance?: unknown } | null>)[WORKFLOW_MACHINE_ARG] : null;
	return typeof stamp?.instance === "string" && stamp.instance.startsWith(WORKFLOW_SPACE_PREFIX);
}

/** Set on a job a workflow started: where the files it makes are saved. */
export const WORKFLOW_SAVE_ARG = "__workflowSave";

/**
 * Where a workflow step's files go: the media library of the HighLevel location the workflow
 * belongs to, or a bucket in the Hugging Face account an agency (`company`) or a location connected
 * for its workflows. Never this site's shared location or storage: a save that cannot reach its
 * target fails.
 */
export type WorkflowSave = {
	target: "highlevel" | "huggingface";
	/** Whose connection writes it. For `highlevel` always the location. */
	scope: "company" | "location";
	/** The company id or the location id, by scope; with a named key of that scope's, keyedScopeId. */
	id: string;
	/** The location the workflow ran in. */
	location: string;
};

const SAVE_FIELDS = ["target", "scope", "id", "location"] as const;

/** The argument that tells a job where to save; null without a workflow secret. */
export function workflowSaveArgs(save: WorkflowSave, userId: string, now = Date.now(), env: Env = process.env): Record<string, unknown> | null {
	const stamp = signWorkflowStamp("save", { target: save.target, scope: save.scope, id: save.id, location: save.location }, userId, now, env);
	return stamp ? { [WORKFLOW_SAVE_ARG]: stamp } : null;
}

/** A raw save stamp (as a job's arguments or an upload request carries it), when it verifies for this user. */
export function verifyWorkflowSave(raw: unknown, userId: string | null | undefined, now = Date.now(), env: Env = process.env): WorkflowSave | null {
	const f = verifyWorkflowStamp("save", raw, SAVE_FIELDS, userId, now, env);
	if (!f) return null;
	if (f.target !== "highlevel" && f.target !== "huggingface") return null;
	if (f.scope !== "company" && f.scope !== "location") return null;
	if (f.target === "highlevel" && (f.scope !== "location" || f.id !== f.location)) return null;
	return { target: f.target, scope: f.scope, id: f.id, location: f.location };
}

/** Where a job's files are saved, when its stamp verifies for the job's user. */
export function workflowSaveOf(args: unknown, userId: string | null | undefined, now = Date.now(), env: Env = process.env): WorkflowSave | null {
	if (!args || typeof args !== "object") return null;
	return verifyWorkflowSave((args as Record<string, unknown>)[WORKFLOW_SAVE_ARG], userId, now, env);
}

/** The job carries a save marker at all, signed or not: its files go to that target or nowhere. */
export function hasWorkflowSaveArg(args: unknown): boolean {
	return !!args && typeof args === "object" && (args as Record<string, unknown>)[WORKFLOW_SAVE_ARG] !== undefined;
}
