import { PRESENCE_WINDOW_MS, type MachineView } from "@/lib/fleet/types";

/** Image tags for the Salad transcription replica. Distinct from clore-sha-*. */
export const TRANSCRIBE_IMAGE_PREFIX = "transcribe";

export const SALAD_TRANSCRIBE_TOOLS = [
	"source_transcribe",
	"project_transcribe",
] as const;

export function isTranscribeImageTag(tag: string | null | undefined): boolean {
	return (tag ?? "").trim().toLowerCase().startsWith(TRANSCRIBE_IMAGE_PREFIX);
}

export function isTranscribeReplica(
	machine: Pick<MachineView, "imageTag">,
): boolean {
	return isTranscribeImageTag(machine.imageTag);
}

export function isSaladTranscribeTool(tool: string | null | undefined): boolean {
	return (
		typeof tool === "string" &&
		(SALAD_TRANSCRIBE_TOOLS as readonly string[]).includes(tool)
	);
}

/**
 * Any Salad transcription image that is heartbeating. Enabled, ready, and the
 * whisper stamp do not matter: a new box, a buried box, and a cordoned box can
 * all take a transcript. A 3060 editor's Chrome waits its turn while one is up
 * (EDITOR_TRANSCRIBE_GRACE_MS).
 */
export function transcribeReplicaReady(
	machines: MachineView[],
	now: number,
): boolean {
	return machines.some(
		(m) => isTranscribeReplica(m) && now - m.lastSeenAt <= PRESENCE_WINDOW_MS,
	);
}

/** One of them was told to be silent for a while (lib/fleet/quiet.ts): it is free, and asks for work when that is over. */
export function transcribeReplicaQuiet(machines: readonly MachineView[], now: number): boolean {
	return machines.some((m) => isTranscribeReplica(m) && (m.quietUntil ?? 0) > now);
}

/** No heartbeat this long means that box is gone. Longer than one 60s chunk
 * so a live machine is not stolen mid-slice. */
export const TRANSCRIBE_ORPHAN_AFTER_MS = 3 * 60_000;

/** A running transcription whose holder is still working. A Clore claim is not
 * live: the next Salad box takes the job and continues the saved chunks. A
 * Salad box's heartbeat is not enough either: it comes back from a restart under
 * the same instance id, no longer running the job, so its claim beat decides.
 *
 * A claim with recent progress is live whoever holds it. A user's tab claims
 * with no instance id and pulses every 12s (transcribe-handoff-client.ts);
 * handing that job to a box ran it twice, with both writing transcripts. */
export function transcribeClaimIsLive(
	_instanceId: string | null | undefined,
	_machines: Pick<
		MachineView,
		"instanceId" | "provider" | "imageTag" | "lastSeenAt"
	>[],
	now: number,
	updatedAt?: number | null,
): boolean {
	return (
		typeof updatedAt === "number" &&
		Number.isFinite(updatedAt) &&
		now - updatedAt <= TRANSCRIBE_ORPHAN_AFTER_MS
	);
}

/** Insert row for the first heartbeat of a transcription image. Null for other tags. */
export function transcribeReplicaInsert(
	instanceId: string,
	imageTag: string | null,
	nowIso: string,
): Record<string, unknown> | null {
	if (!instanceId || !isTranscribeImageTag(imageTag)) return null;
	return {
		instance_id: instanceId,
		provider: "salad",
		status: "ready",
		enabled: true,
		max_contexts: 1,
		gpu_mode: "idle",
		contexts: 0,
		image_tag: imageTag,
		notes: "transcribe replica",
		last_seen_at: nowIso,
		updated_at: nowIso,
	};
}
