/**
 * lib/fleet/claim-v2-flags.ts — Who claims work through the v2 claim
 * (POST /api/worker/claim, lib/fleet/claim-v2.ts), which lanes a machine's
 * own loop asks for there, and the `claimV2` field the pending reply carries
 * (routing design §3.3, task T9).
 *
 * JOB_CLAIM_V2_FAMILIES names who is on v2: image families (transcribe,
 * vision, ai-image-video, browser-editor) and runner kinds (salad_transcribe,
 * clore_comfy, own_gpu, ...), comma or space separated, any case.
 * Empty or unset is nobody: the claim route answers `{ v2: false }`, and
 * claimV2ReplyFor returns undefined, so the pending reply has no `claimV2`
 * key at all and its bytes are today's. The value is read on every call, so
 * a change reaches the next request.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { machineFamily, parseImageFamily } from "@/lib/fleet/image-family";
import { isLlmOnlyNotes } from "@/lib/fleet/registry";
import type { FeatureStatus, MachineView } from "@/lib/fleet/types";
import {
	type Lane,
	lanesForRunner,
	pageClaims,
	type RunnerKind,
	type RunnerMachine,
	runnerKindForMachine,
} from "@/lib/mcp/job-lanes";

type Env = Record<string, string | undefined>;

export const CLAIM_V2_FAMILIES_ENV = "JOB_CLAIM_V2_FAMILIES";

/** The names JOB_CLAIM_V2_FAMILIES lists, lowercased. */
export function claimV2Tokens(env: Env = process.env): Set<string> {
	const raw = env[CLAIM_V2_FAMILIES_ENV] ?? "";
	return new Set(
		raw
			.split(/[\s,]+/)
			.map((t) => t.trim().toLowerCase())
			.filter(Boolean),
	);
}

/** Anyone at all on v2. False keeps every reply as it is today. */
export function claimV2Configured(env: Env = process.env): boolean {
	return claimV2Tokens(env).size > 0;
}

/** This family or runner kind is on v2. */
export function claimV2Enabled(familyOrKind: string | null | undefined, env: Env = process.env): boolean {
	const name = (familyOrKind ?? "").trim().toLowerCase();
	return name !== "" && claimV2Tokens(env).has(name);
}

/** This machine is on v2: its image family or its runner kind is listed. */
export function claimV2EnabledFor(
	machine: RunnerMachine,
	kind: RunnerKind | null = runnerKindForMachine(machine),
	env: Env = process.env,
): boolean {
	if (!kind) return false;
	return claimV2Enabled(kind, env) || claimV2Enabled(machineFamily(machine), env);
}

/**
 * A lane a page claims (the user's tab, a box's Chrome page:
 * POST /api/mcp/jobs, isRunnableHere), not the machine's own loop:
 * lib/mcp/job-lanes.ts pageClaims itself, so the two cannot drift. A box's
 * controller answers language jobs in the editor page.
 */
export const pageClaimsLane: (kind: RunnerKind, lane: Lane) => boolean = pageClaims;

/**
 * The lanes this machine's own loop claims through /api/worker/claim: what
 * job-lanes.ts lets its kind and state serve, less what its pages claim. So
 * an editor box's loop gets language at most (on the 9B
 * tier, whose controller answers it). The claim wrapper still applies every
 * rule of today's scheduler to each job, so these lanes only narrow what it
 * looks at. Two replicas are read the way the scheduler reads them, not by
 * lanesForRunner's machine state:
 * - a transcribe replica keeps its lane whatever its status or cordon says,
 *   as the scheduler gives one a transcript then (transcribe-replica.ts
 *   transcribeReplicaReady);
 * - a vision replica always heartbeats gpu_mode "llm" (workers/vision/src/
 *   server.mjs heartbeatParams), which lanesForRunner reads as a
 *   language-only box and so gives no lane, while the scheduler sends it
 *   vision work all the same; its lanes come from its vision features.
 */
export function machineLoopLanes(kind: RunnerKind, machine?: RunnerMachine | null): Lane[] {
	let lanes: Lane[];
	if (kind === "salad_transcribe") lanes = lanesForRunner(kind);
	else if (kind === "salad_vision" && machine?.gpuMode === "llm") lanes = lanesForRunner(kind, { ...machine, gpuMode: "idle" });
	else lanes = lanesForRunner(kind, machine);
	return lanes.filter((lane) => !pageClaimsLane(kind, lane));
}

/** The pending reply's `claimV2` (routing design §3.3: an unknown field to old images). */
export interface ClaimV2ReplyField {
	enabled: boolean;
	runnerKind?: RunnerKind;
	lanes?: Lane[];
}

/**
 * The pending reply's `claimV2` for this machine. Undefined while nobody is
 * on v2 (the key is then left out of the JSON); `{ enabled: false }` for a
 * machine that is not; otherwise its runner kind and the lanes its loop
 * claims.
 */
export function claimV2ReplyFor(
	machine: RunnerMachine | null | undefined,
	env: Env = process.env,
): ClaimV2ReplyField | undefined {
	if (!claimV2Configured(env)) return undefined;
	if (!machine) return { enabled: false };
	const kind = runnerKindForMachine(machine);
	if (!kind || !claimV2EnabledFor(machine, kind, env)) return { enabled: false };
	return { enabled: true, runnerKind: kind, lanes: machineLoopLanes(kind, machine) };
}

/**
 * The machine fields claimV2ReplyFor reads, from worker_instances and
 * machine_capabilities, for a caller that has not loaded the fleet (the
 * pending route's empty-backlog reply). Null for an unknown instance.
 */
export async function loadRunnerMachine(
	supabase: SupabaseClient,
	instanceId: string,
): Promise<(RunnerMachine & { dedicatedUserId: string | null }) | null> {
	const [{ data: row }, { data: caps }] = await Promise.all([
		supabase
			.from("worker_instances")
			.select(
				"instance_id, provider, status, enabled, gpu_mode, image_tag, image_family, llm_tier, notes, dedicated_user_id",
			)
			.eq("instance_id", instanceId)
			.maybeSingle(),
		supabase.from("machine_capabilities").select("feature, status").eq("instance_id", instanceId),
	]);
	if (!row) return null;
	const features: Record<string, FeatureStatus> = {};
	for (const c of caps ?? []) features[String(c.feature)] = c.status as FeatureStatus;
	const r = row as Record<string, unknown>;
	return {
		instanceId: String(r.instance_id),
		provider: ((r.provider as MachineView["provider"]) || "salad") as MachineView["provider"],
		status: ((r.status as MachineView["status"]) || "ready") as MachineView["status"],
		enabled: r.enabled !== false,
		gpuMode: ((r.gpu_mode as MachineView["gpuMode"]) || "idle") as MachineView["gpuMode"],
		imageTag: (r.image_tag as string | null) ?? null,
		imageFamily: parseImageFamily(r.image_family),
		llmTier: (r.llm_tier as string | null) ?? null,
		llmOnly: isLlmOnlyNotes(r.notes as string | null),
		features,
		dedicatedUserId: (r.dedicated_user_id as string | null) ?? null,
	};
}

/**
 * claimV2ReplyFor for an instance id alone. Reads nothing while nobody is on
 * v2, so the empty-backlog pending reply costs what it does today.
 */
export async function claimV2ReplyForInstance(
	supabase: SupabaseClient,
	instanceId: string | null | undefined,
	env: Env = process.env,
): Promise<ClaimV2ReplyField | undefined> {
	if (!claimV2Configured(env)) return undefined;
	if (!instanceId) return { enabled: false };
	const machine = await loadRunnerMachine(supabase, instanceId).catch(() => null);
	return claimV2ReplyFor(machine, env);
}
