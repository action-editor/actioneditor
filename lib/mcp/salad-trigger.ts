/**
 * lib/mcp/salad-trigger.ts — Keep-alive poke for a cloud worker the user
 * already occupies. Not a second scheduler: `/api/worker/pending` assigns
 * turns. dispatchBrowserJob must not pick a new machine.
 *
 * The SALAD_WORKER_CONTROL_URL / SALAD_CONTROL_TOKEN env pair is synthetic
 * machine zero so nothing breaks before any registry rows exist.
 */

import { mintAuthorizeUrl } from "@/lib/fleet/authorize";
import {
	controlAuthFor,
	liveOccupancyForUser,
	loadMachines,
	loadOccupancy,
	markUnhealthy,
	releaseOccupancy,
	syntheticSaladMachine,
} from "@/lib/fleet/registry";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isWorkerAuthConfigured } from "./worker-auth";

export interface EnsureWorkerOptions {
	userId: string;
	pipelineId?: string | null;
	/** Public base URL of the app the headless worker should load. */
	appBaseUrl?: string;
}

function resolveAppBaseUrl(explicit?: string): string | null {
	return (
		explicit ||
		process.env.WORKER_APP_BASE_URL ||
		process.env.PUBLIC_APP_URL ||
		process.env.PUBLIC_SITE_URL ||
		null
	);
}

/**
 * True when a cloud worker can be used: dedicated signing secret plus either
 * the Salad env pair, a Clore key, or FLEET_ENABLED.
 */
export function isSaladFallbackConfigured(): boolean {
	if (!isWorkerAuthConfigured()) return false;
	if (process.env.SALAD_WORKER_CONTROL_URL && process.env.SALAD_CONTROL_TOKEN) {
		return true;
	}
	if (process.env.CLORE_API_KEY) return true;
	if (process.env.FLEET_ENABLED === "1") return true;
	return false;
}

export const isCloudFallbackConfigured = isSaladFallbackConfigured;

/**
 * Keep-alive only. Pokes `/control/ensure-worker` iff the user holds a live
 * occupancy lease AND that machine is in gpu_mode=chrome. Never starts Chrome
 * during Comfy. Never picks a new machine.
 */
export async function ensureCloudWorker(opts: EnsureWorkerOptions): Promise<boolean> {
	if (!isSaladFallbackConfigured()) return false;
	const appBase = resolveAppBaseUrl(opts.appBaseUrl);
	if (!appBase) return false;

	const supabase = getServiceSupabase();
	const now = Date.now();
	const [machines, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	const lease =
		liveOccupancyForUser(occupancy, opts.userId, now, "chrome_interactive") ??
		liveOccupancyForUser(occupancy, opts.userId, now, "llm_interactive");
	if (!lease) return false;

	const machine =
		machines.find((m) => m.instanceId === lease.instanceId) ??
		(lease.instanceId === "salad-env" ? syntheticSaladMachine() : null);
	if (!machine?.controlUrl) return false;
	if (machine.gpuMode === "comfy") return false;
	if (machine.gpuMode === "llm") return false;

	const token = controlAuthFor(machine);
	if (!token) return false;

	const authorizeUrl = mintAuthorizeUrl({
		userId: opts.userId,
		pipelineId: opts.pipelineId ?? null,
		instanceId: machine.instanceId,
		appBaseUrl: appBase,
	});
	if (!authorizeUrl) return false;

	try {
		const res = await fetch(`${machine.controlUrl.replace(/\/$/, "")}/control/ensure-worker`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({
				userId: opts.userId,
				pipelineId: opts.pipelineId ?? null,
				authorizeUrl,
			}),
		});
		if (!res.ok) {
			await markUnhealthy(machine.instanceId, `ensure-worker ${res.status}`, supabase);
			await releaseOccupancy(opts.userId, supabase);
			return false;
		}
		return true;
	} catch {
		await markUnhealthy(machine.instanceId, "ensure-worker network error", supabase);
		await releaseOccupancy(opts.userId, supabase);
		return false;
	}
}

/** @deprecated Use ensureCloudWorker. Keep-alive, does not pick a machine. */
export async function ensureSaladWorker(opts: EnsureWorkerOptions): Promise<boolean> {
	return ensureCloudWorker(opts);
}
