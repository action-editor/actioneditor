/**
 * A rented box reports when headless Chrome could not open the worker page.
 * The machine status keeps the message, and after repeated failures the
 * pending job does too, so the render does not sit pending with an empty error.
 */

import { isQwen38TextTool } from "@/lib/fleet/features";
import type { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

export const CHROME_OPEN_FEATURE = "chrome_open";
/** Consecutive open failures before the pending job is stamped. */
export const CHROME_OPEN_JOB_AFTER = 3;
export const CHROME_OPEN_JOB_PREFIX = "Chrome could not open the worker page: ";

export function chromeOpenJobMessage(message: string): string {
	const detail = message.replace(/\s+/g, " ").trim().slice(0, 240);
	return `${CHROME_OPEN_JOB_PREFIX}${detail}`.slice(0, 320);
}

export function isChromeOpenJobMessage(error: string | null | undefined): boolean {
	return typeof error === "string" && error.startsWith(CHROME_OPEN_JOB_PREFIX);
}

type JobRow = {
	id: string;
	tool?: string | null;
	error: string | null;
	instance_id: string | null;
	args: Record<string, unknown> | null;
};

export function jobPinnedToInstance(
	job: Pick<JobRow, "instance_id" | "args">,
	instanceId: string,
): boolean {
	const pin =
		typeof job.args?.__instanceId === "string" ? job.args.__instanceId.trim() : "";
	if (pin) return pin === instanceId;
	if (job.instance_id) return job.instance_id === instanceId;
	return false;
}

/**
 * Whether a Chrome-open failure on `instanceId` is this job's problem. A
 * language job (director_ask, social meta, clip ideas) is answered by
 * llama-server on the same box and never opens the worker page, so the
 * stamp would only put a Chrome message on a job that is about to succeed.
 */
export function chromeOpenStampApplies(
	job: Pick<JobRow, "tool" | "instance_id" | "args">,
	instanceId: string,
): boolean {
	if (job.tool && isQwen38TextTool(job.tool)) return false;
	return jobPinnedToInstance(job, instanceId);
}

export async function recordChromeOpenFromQuery(
	supabase: ServiceClient,
	instanceId: string,
	params: { get(name: string): string | null },
	nowIso: string,
): Promise<void> {
	const raw = params.get("chromeFailures");
	if (raw == null) return;
	const failures = Number.parseInt(raw, 10) || 0;
	const message = (params.get("chromeError") ?? "").replace(/\s+/g, " ").trim();
	const userId = (params.get("chromeErrorUser") ?? "").trim() || null;
	// A count without a message is still a failure. Do not treat it as the page opening.
	if (failures > 0) {
		if (!message) return;
		await supabase.from("machine_capabilities").upsert(
			{
				instance_id: instanceId,
				feature: CHROME_OPEN_FEATURE,
				status: "fail",
				checked_at: nowIso,
				detail: {
					message: message.slice(0, 300),
					failures,
					userId,
				},
			},
			{ onConflict: "instance_id,feature" },
		);
		if (userId && failures >= CHROME_OPEN_JOB_AFTER) {
			await stampChromeOpenOnJobs(
				supabase,
				instanceId,
				userId,
				chromeOpenJobMessage(message),
				nowIso,
			);
		}
		return;
	}
	const { data: existing } = await supabase
		.from("machine_capabilities")
		.select("status, detail")
		.eq("instance_id", instanceId)
		.eq("feature", CHROME_OPEN_FEATURE)
		.maybeSingle();
	if (existing?.status !== "fail") return;
	const storedUserId = chromeOpenDetailUserId(existing.detail);
	await supabase.from("machine_capabilities").upsert(
		{
			instance_id: instanceId,
			feature: CHROME_OPEN_FEATURE,
			status: "pass",
			checked_at: nowIso,
			detail: { message: null, failures: 0 },
		},
		{ onConflict: "instance_id,feature" },
	);
	await clearChromeOpenOnJobs(supabase, instanceId, storedUserId, nowIso);
}

function chromeOpenDetailUserId(detail: unknown): string | null {
	if (!detail || typeof detail !== "object") return null;
	const userId = (detail as { userId?: unknown }).userId;
	return typeof userId === "string" && userId.trim() ? userId.trim() : null;
}

async function stampChromeOpenOnJobs(
	supabase: ServiceClient,
	instanceId: string,
	userId: string,
	message: string,
	nowIso: string,
): Promise<void> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id, tool, error, instance_id, args")
		.eq("user_id", userId)
		.eq("status", "pending")
		.limit(30);
	const rows = (data ?? []) as JobRow[];
	await Promise.all(
		rows
			.filter(
				(job) =>
					chromeOpenStampApplies(job, instanceId) && job.error !== message,
			)
			.map((job) =>
				supabase
					.from("mcp_jobs")
					.update({
						error: message,
						progress: {
							phase: "queued",
							stage: "chrome",
							message,
							progress: 0,
						},
						updated_at: nowIso,
					})
					.eq("id", job.id)
					.eq("status", "pending"),
			),
	);
}

async function clearChromeOpenOnJobs(
	supabase: ServiceClient,
	instanceId: string,
	userId: string | null,
	nowIso: string,
): Promise<void> {
	// The pin may live on instance_id or only in args.__instanceId. The failure
	// row's user id covers the args-only case; a later heartbeat no longer sends it.
	const selects = [
		supabase
			.from("mcp_jobs")
			.select("id, tool, error, instance_id, args")
			.eq("instance_id", instanceId)
			.eq("status", "pending")
			.limit(30),
	];
	if (userId) {
		selects.push(
			supabase
				.from("mcp_jobs")
				.select("id, tool, error, instance_id, args")
				.eq("user_id", userId)
				.eq("status", "pending")
				.limit(30),
		);
	}
	const loaded = await Promise.all(selects);
	const jobs = new Map<string, JobRow>();
	for (const { data } of loaded) {
		for (const job of (data ?? []) as JobRow[]) {
			if (!isChromeOpenJobMessage(job.error)) continue;
			if (!jobPinnedToInstance(job, instanceId)) continue;
			jobs.set(job.id, job);
		}
	}
	await Promise.all(
		[...jobs.values()].map((job) =>
			supabase
				.from("mcp_jobs")
				.update({
					error: null,
					progress: { phase: "queued", progress: 0 },
					updated_at: nowIso,
				})
				.eq("id", job.id)
				.eq("status", "pending"),
		),
	);
}
