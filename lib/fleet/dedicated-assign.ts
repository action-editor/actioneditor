/**
 * Persist dedicated owner on worker_instances. Used by the MCP fleet tools.
 */

import {
	applyOccupancyUpdates,
	loadMachines,
	loadOccupancy,
} from "./registry";
import { occupancyClass, occupyingOn } from "./scheduler";
import { emailLikePattern } from "@/lib/auth/app-user";
import { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

export async function resolveUserId(opts: {
	userId?: string | null;
	email?: string | null;
	supabase?: ServiceClient;
}): Promise<string> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const userId = (opts.userId ?? "").trim();
	if (userId) return userId;
	const email = (opts.email ?? "").trim().toLowerCase();
	if (!email) throw new Error("userId or email is required");
	const { data, error } = await supabase
		.from("users")
		.select("id")
		.ilike("email", emailLikePattern(email))
		.limit(1)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data?.id) throw new Error(`No user with email ${email}`);
	return data.id as string;
}

export async function stampDedicated(opts: {
	instanceId: string;
	userId: string;
	yieldAllOccupancy?: boolean;
	supabase?: ServiceClient;
	now?: number;
}): Promise<void> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const now = opts.now ?? Date.now();
	const occupancy = await loadOccupancy(supabase, now);
	const others = occupyingOn(occupancy, opts.instanceId, now).filter(
		(r) => opts.yieldAllOccupancy || r.userId !== opts.userId,
	);
	if (others.length > 0) {
		await applyOccupancyUpdates(
			others.map((r) => ({
				op: "yield" as const,
				userId: r.userId,
				instanceId: opts.instanceId,
				lastServedAt: now,
				jobClass: occupancyClass(r),
			})),
			now,
			supabase,
		);
	}
	const { error } = await supabase
		.from("worker_instances")
		.update({
			dedicated_user_id: opts.userId,
			dedicated_at: new Date(now).toISOString(),
			updated_at: new Date(now).toISOString(),
		})
		.eq("instance_id", opts.instanceId)
		.neq("status", "terminated");
	if (error) throw new Error(error.message);
}

export async function clearDedicated(opts: {
	instanceId: string;
	supabase?: ServiceClient;
}): Promise<number> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const nowIso = new Date().toISOString();
	let q = supabase
		.from("worker_instances")
		.update({
			dedicated_user_id: null,
			dedicated_at: null,
			updated_at: nowIso,
		})
		.neq("status", "terminated");
	if (!opts.instanceId) throw new Error("instanceId is required");
	q = q.eq("instance_id", opts.instanceId);
	const { data, error } = await q.select("instance_id");
	if (error) throw new Error(error.message);
	return data?.length ?? 0;
}

export async function transferDedicatedOwner(opts: {
	fromId: string;
	toId: string;
	supabase?: ServiceClient;
	now?: number;
}): Promise<void> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const machines = await loadMachines(supabase);
	const from = machines.find((m) => m.instanceId === opts.fromId);
	if (!from?.dedicatedUserId) {
		throw new Error(`No dedicated owner on ${opts.fromId}`);
	}
	await stampDedicated({
		instanceId: opts.toId,
		userId: from.dedicatedUserId,
		yieldAllOccupancy: true,
		supabase,
		now: opts.now,
	});
	const occupancy = await loadOccupancy(supabase, opts.now ?? Date.now());
	const now = opts.now ?? Date.now();
	const leftover = occupyingOn(occupancy, opts.fromId, now);
	if (leftover.length > 0) {
		await applyOccupancyUpdates(
			leftover.map((r) => ({
				op: "yield" as const,
				userId: r.userId,
				instanceId: opts.fromId,
				lastServedAt: now,
				jobClass: occupancyClass(r),
			})),
			now,
			supabase,
		);
	}
	await supabase
		.from("worker_instances")
		.update({
			dedicated_user_id: null,
			dedicated_at: null,
			updated_at: new Date().toISOString(),
		})
		.eq("instance_id", opts.fromId);
}
