import { isSidecarTool } from "@/lib/fleet/features";
import { type MachineView, PRESENCE_WINDOW_MS } from "@/lib/fleet/types";

/**
 * A pinned box that has been silent this long is not coming back for the retry.
 * Several presence windows, so a box between heartbeats keeps its job.
 */
export const DEAD_PIN_AFTER_MS = PRESENCE_WINDOW_MS * 3;

/** Set on a job whose box pin must never lapse (worker_test, an operator's own test). */
export const PIN_HARD_ARG = "__pinHard";

/** How long a soft pin holds, in ms. `0` keeps every pin as it was before soft pins. */
export const SOFT_PIN_ENV = "JOB_SOFT_PIN_MS";

export const DEFAULT_SOFT_PIN_MS = 5 * 60_000;

export type SoftPinEnv = Readonly<Record<string, string | undefined>>;

function processEnv(): SoftPinEnv {
	return typeof process !== "undefined" && process.env ? process.env : {};
}

function text(v: unknown): string | null {
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** The box a job is pinned to: `__instanceId`, else the caller's `instanceId`. */
export function pinOf(args: Record<string, unknown> | null | undefined): string | null {
	if (!args) return null;
	return text(args.__instanceId) ?? text(args.instanceId);
}

/**
 * A pin that holds for good, whatever JOB_SOFT_PIN_MS says: one marked
 * `__pinHard`, an editor session's realm (`__sessionId`, `__deviceId`: its
 * project lives only there), a Street Interview and the plate and line jobs
 * it spawns (`__parallelBoxes`, `__parentJobId`, `__plate`, `__line`), and a
 * model warm-up meant for one box (`__aiLoadRouted`).
 */
export function isHardPin(args: Record<string, unknown> | null | undefined): boolean {
	if (!args) return false;
	if (args[PIN_HARD_ARG] === true) return true;
	if (text(args.__sessionId) || text(args.__deviceId)) return true;
	if (args.__parallelBoxes != null || args.__plate != null || args.__line != null) return true;
	if (text(args.__parentJobId)) return true;
	return args.__aiLoadRouted === true;
}

/**
 * JOB_SOFT_PIN_MS, read at call time. Unset or unreadable (`5m`) keeps the
 * 5 min default; `0`, a negative number, `off` or `false` turns soft pins off.
 */
export function softPinMs(env: SoftPinEnv = processEnv()): number {
	const raw = (env[SOFT_PIN_ENV] ?? "").trim().toLowerCase();
	if (!raw) return DEFAULT_SOFT_PIN_MS;
	if (raw === "off" || raw === "false" || raw === "no") return 0;
	const n = Number(raw);
	if (!Number.isFinite(n)) return DEFAULT_SOFT_PIN_MS;
	return Math.max(0, Math.floor(n));
}

/** When a pending job's pin started: the later of its creation and a requeue (`__requeuedAt`). */
export function pinnedSinceMs(args: Record<string, unknown> | null | undefined, createdAt: number): number {
	const requeued = Number(args?.__requeuedAt);
	return Number.isFinite(requeued) && requeued > createdAt ? requeued : createdAt;
}

/**
 * The job's box pin has lapsed: it has one, it is not hard (isHardPin), soft
 * pins are on, and it has waited JOB_SOFT_PIN_MS since it was created or
 * requeued. An unreadable clock keeps the pin.
 */
export function softPinExpired(
	args: Record<string, unknown> | null | undefined,
	createdAt: number,
	now: number,
	env: SoftPinEnv = processEnv(),
): boolean {
	if (!pinOf(args) || isHardPin(args)) return false;
	const ms = softPinMs(env);
	if (ms <= 0) return false;
	const since = pinnedSinceMs(args, createdAt);
	if (!Number.isFinite(since) || !Number.isFinite(now)) return false;
	return now - since >= ms;
}

/**
 * The tools whose pin may lapse while the fleet still claims the old way: the
 * box-run sidecars (vision, layout QC, compare, SVG, Blender, rooms). Only
 * the box's own controller or Salad loop claims one (PATCH /api/worker/jobs),
 * and nothing there reads the pin, so the scheduler is the whole of it. A
 * job a Chrome page claims keeps its pin: isRunnableHere and POST
 * /api/mcp/jobs refuse it on any other box, and seating its user there would
 * only waste the seat. Language, transcription and Comfy jobs keep theirs.
 */
export function softPinTool(tool: string): boolean {
	return isSidecarTool(tool);
}

/**
 * Another box may take this pending job although it is pinned elsewhere: a
 * sidecar whose soft pin has lapsed.
 */
export function softPinReleased(
	job: { tool: string; args: Record<string, unknown>; createdAt: number },
	now: number,
	env: SoftPinEnv = processEnv(),
): boolean {
	return softPinTool(job.tool) && softPinExpired(job.args, job.createdAt, now, env);
}

/**
 * Retry args with `__instanceId` / `instanceId` removed when that box is gone.
 *
 * Every box but the pinned one skips a pinned job (scheduler.ts), so a retry that
 * keeps the pin of a dead box waits out the unclaimed window and fails again.
 * A live pin is kept: the job may need that box's model or session.
 */
export function dropDeadPin(
	args: Record<string, unknown>,
	machines: Pick<MachineView, "instanceId" | "lastSeenAt">[],
	now: number,
): Record<string, unknown> {
	const pin = pinOf(args);
	if (!pin) return args;
	const alive = machines.some(
		(m) => m.instanceId === pin && now - m.lastSeenAt <= DEAD_PIN_AFTER_MS,
	);
	if (alive) return args;
	const { __instanceId: _pin, instanceId: _named, ...rest } = args;
	return rest;
}
