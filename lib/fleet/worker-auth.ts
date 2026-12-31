import { timingSafeEqual } from "node:crypto";
import type { AppRequest } from "@/src/web/http";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { isUserOwnedMachine, type OwnerMachine } from "./machine-owner";
import { withSpaceBorrowers } from "./shared-space";
import { isWorkflowMachineId } from "./workflow-stamp";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

/**
 * Shared Bearer check for the worker routes that only need a yes or no
 * (pending, claim, heartbeat, runtime, probe, own-cloud-idle): the same rule as
 * {@link authenticateWorker}, which says who is asking. `bodyInstanceId`: the
 * instance a JSON body names, for the routes whose callers put it there.
 */
export async function authorizedWorkerRequest(
	req: AppRequest,
	supabase: ServiceClient,
	opts: { bodyInstanceId?: unknown } = {},
): Promise<boolean> {
	return (await authenticateWorker(req, supabase, opts)) !== null;
}

/**
 * Who a worker request acts as, after its token is checked.
 *
 * - `shared`: the operator's SALAD_CONTROL_TOKEN, which every replica of the
 *   operator's Salad container groups holds. It may name any machine that has
 *   no token of its own (`?instanceId=` or the body's), as Salad replicas
 *   always have, and nothing else: see {@link sharedTokenMayActAs}.
 * - otherwise the machine whose own `control_token` was presented. That is the
 *   only instance it may act as: a body that names another one is refused.
 *
 * `machine` is the row's identity (provider, owner) for machine-owner.ts, or a
 * bare shared-fleet machine when the shared token names an instance with no
 * row. Null only for the shared token naming no instance at all.
 */
export interface WorkerIdentity {
	instanceId: string | null;
	shared: boolean;
	machine: OwnerMachine | null;
}

function presentedBearer(req: AppRequest): string | null {
	const h = req.headers.get("authorization") || "";
	const m = h.match(/^Bearer\s+(.+)$/i);
	const token = m?.[1]?.trim();
	return token ? token : null;
}

function sameToken(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	if (x.length !== y.length || x.length === 0) return false;
	return timingSafeEqual(x, y);
}

/**
 * Whether the shared SALAD_CONTROL_TOKEN may act as this machine.
 *
 * The token is one secret in the environment of every Salad replica, on
 * machines we do not own. It used to pass for any instance id at all, so a
 * holder could poll as a rented Clore box, a person's own GPU machine or
 * desktop app, or a HighLevel workflow machine, and be handed their jobs and
 * their users' sign-in links. It is now good only for the pool it was made for:
 *
 *   - never a machine with a `control_token` of its own (every Clore rental,
 *     own-cloud machine and workflow pool machine is made with one, and must
 *     present it). A row whose stored token is this same value still passes.
 *   - never a person's own machine (a `gpu-aws-…` / `gpu-desktop-…` id, or an
 *     own-GPU / own-cloud provider), with or without a row.
 *   - never a HighLevel workflow machine (`wf-…`).
 *
 * What is left is a Salad replica's row (made on its first heartbeat, with no
 * token), a box the operator registered by hand without one, and an id with
 * no row yet (a new replica's first poll). One Salad replica can still name
 * another: that needs a token per replica, which the replicas do not have yet.
 */
export function sharedTokenMayActAs(
	instanceId: string,
	row: { provider?: unknown; control_token?: unknown } | null | undefined,
	presented: string,
): boolean {
	if (isWorkflowMachineId(instanceId)) return false;
	const provider = typeof row?.provider === "string" ? row.provider : null;
	if (isUserOwnedMachine({ instanceId, provider })) return false;
	const own = typeof row?.control_token === "string" ? row.control_token : "";
	if (own && !sameToken(presented, own)) return false;
	return true;
}

function clean(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

type MachineRow = {
	instance_id?: unknown;
	provider?: unknown;
	dedicated_user_id?: unknown;
	control_token?: unknown;
	status?: unknown;
	enabled?: unknown;
};

/**
 * A machine that was given back: its order is cancelled or its group closed, and its row is kept as a record. The
 * computer belongs to somebody else, who may have kept the token and the sign-in links it was given. It gets nothing
 * from this site any more, and nothing it sends counts. A machine that is only turned off is not over: it may still
 * be finishing a job.
 */
export function rentalIsOver(row: { status?: unknown; enabled?: unknown } | null | undefined): boolean {
	return row?.status === "terminated" && row.enabled === false;
}

/**
 * A machine's row, or null when there is none. Throws when the database does not answer, twice: "unauthorized" would
 * tell a machine that its token is wrong, and one that reports finished work never sends it again after that, as it
 * does after a server error (workers/ai-image-video/src/wake-cadence.mjs patchUntilAnswered).
 */
async function machineRow(supabase: ServiceClient, by: "instance_id" | "control_token", value: string): Promise<MachineRow | null> {
	const read = () =>
		supabase
			.from("worker_instances")
			.select("instance_id, provider, dedicated_user_id, control_token, status, enabled")
			.eq(by, value)
			.maybeSingle();
	const first = await read();
	const { data, error } = first.error ? await read() : first;
	// More than one machine with this token is an answer: it names none.
	if (error && error.code !== "PGRST116") throw new Error(`the machine's row could not be read: ${error.message}`);
	return data as MachineRow | null;
}

async function machineOf(supabase: ServiceClient, instanceId: string, row: MachineRow | null | undefined): Promise<OwnerMachine> {
	const machine: OwnerMachine = {
		instanceId,
		provider: typeof row?.provider === "string" ? row.provider : null,
		dedicatedUserId: typeof row?.dedicated_user_id === "string" ? row.dedicated_user_id : null,
	};
	await withSpaceBorrowers(supabase, [machine]);
	return machine;
}

/**
 * Check a worker request's Bearer token and say which machine it acts as.
 * Null: no token, a wrong token, a body naming another instance than the
 * one whose token was presented, or a machine that was given back
 * ({@link rentalIsOver}).
 *
 * `bodyInstanceId`: the instance the request body names (`instance_id`,
 * `instanceId`), if any. `lookupByToken`: with no instance named anywhere,
 * find the machine by its token (the fleet agent route's old callers).
 * Throws when the database does not answer.
 */
export async function authenticateWorker(
	req: AppRequest,
	supabase: ServiceClient,
	opts: { bodyInstanceId?: unknown; lookupByToken?: boolean } = {},
): Promise<WorkerIdentity | null> {
	const presented = presentedBearer(req);
	if (!presented) return null;
	const fromQuery = clean(req.nextUrl.searchParams.get("instanceId"));
	const fromBody = clean(opts.bodyInstanceId);
	if (fromQuery && fromBody && fromQuery !== fromBody) return null;
	const named = fromQuery ?? fromBody;

	const salad = process.env.SALAD_CONTROL_TOKEN;
	if (salad && sameToken(presented, salad)) {
		if (!named) return { instanceId: null, shared: true, machine: null };
		const row = await machineRow(supabase, "instance_id", named);
		if (!sharedTokenMayActAs(named, row, presented)) return null;
		return { instanceId: named, shared: true, machine: await machineOf(supabase, named, row) };
	}

	if (named) {
		const row = await machineRow(supabase, "instance_id", named);
		if (typeof row?.control_token !== "string" || !sameToken(presented, row.control_token) || rentalIsOver(row)) return null;
		return { instanceId: named, shared: false, machine: await machineOf(supabase, named, row) };
	}
	if (!opts.lookupByToken) return null;
	const row = await machineRow(supabase, "control_token", presented);
	const id = clean(row?.instance_id);
	if (!id || typeof row?.control_token !== "string" || !sameToken(presented, row.control_token) || rentalIsOver(row)) return null;
	return { instanceId: id, shared: false, machine: await machineOf(supabase, id, row) };
}
