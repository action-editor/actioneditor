/**
 * Pure rules for a user's own cloud machine (RunPod pod, Hugging Face Space,
 * Modal app) running the browser-editor image for that user's jobs only.
 * No I/O, so the registry, scheduler and tests can import it.
 * The I/O half is lib/fleet/own-cloud.ts.
 */

import { pinOf } from "./retry-pin";
import { PRESENCE_WINDOW_MS, type MachineView, type Provider } from "./types";

export const OWN_CLOUD_HOSTS = ["runpod", "hf_space", "modal"] as const;
export type OwnCloudHost = (typeof OWN_CLOUD_HOSTS)[number];

export function isOwnCloudHost(v: unknown): v is OwnCloudHost {
	return typeof v === "string" && (OWN_CLOUD_HOSTS as readonly string[]).includes(v);
}

export function isOwnCloudProvider(p: Provider | string | null | undefined): p is OwnCloudHost {
	return isOwnCloudHost(p);
}

export const OWN_CLOUD_LABEL: Readonly<Record<OwnCloudHost, string>> = {
	runpod: "RunPod",
	hf_space: "Hugging Face",
	modal: "Modal",
};

const PREFIX: Readonly<Record<OwnCloudHost, string>> = {
	runpod: "runpod-",
	hf_space: "hfspace-",
	modal: "modal-",
};

/** One machine per user and host. */
export function ownCloudInstanceId(host: OwnCloudHost, userId: string): string {
	return `${PREFIX[host]}${userId}`;
}

/** Whether a machine's id is that of a person's own cloud machine (ownCloudInstanceId). */
export function isOwnCloudInstanceId(instanceId: string | null | undefined): boolean {
	return typeof instanceId === "string" && Object.values(PREFIX).some((prefix) => instanceId.startsWith(prefix));
}

/** Set on a job held for the user's own machine: when the hold started (ms). */
export const OWN_CLOUD_WAIT_ARG = "__ownCloudSince";

/** How long a held job waits for the machine before our cloud may take it. */
export const OWN_CLOUD_WAIT_MS = 5 * 60_000;

/** Do not ask a host to wake more often than this. */
export const OWN_CLOUD_WAKE_EVERY_MS = 60_000;

export function ownCloudMachineUp(
	m: Pick<MachineView, "status" | "enabled" | "lastSeenAt">,
	now: number,
): boolean {
	if (!m.enabled) return false;
	if (m.status !== "ready" && m.status !== "degraded") return false;
	return now - m.lastSeenAt <= PRESENCE_WINDOW_MS;
}

/**
 * Hold this job for the user's own machine: it is worker work with no box
 * chosen yet, and the machine's runner kind serves the job's lanes
 * (`servesJob`, from lib/mcp/job-lanes.ts, injected to keep this file pure).
 */
export function shouldHoldForOwnCloud(opts: {
	args: Record<string, unknown>;
	servesJob: boolean;
}): boolean {
	if (pinOf(opts.args)) return false;
	return opts.servesJob;
}

export function holdArgs(
	args: Record<string, unknown>,
	instanceId: string,
	now: number,
): Record<string, unknown> {
	return { ...args, __instanceId: instanceId, __workerOnly: true, [OWN_CLOUD_WAIT_ARG]: now };
}

/** The hold ran out with the machine still down: our cloud may take it now. */
export function ownCloudHoldExpired(
	args: Record<string, unknown> | null | undefined,
	now: number,
	waitMs = OWN_CLOUD_WAIT_MS,
): boolean {
	const since = Number(args?.[OWN_CLOUD_WAIT_ARG]);
	if (!Number.isFinite(since) || since <= 0) return false;
	return now - since >= waitMs;
}

/**
 * How long a job may stay held for a machine that is up and has not touched a
 * job in that time. A machine that checks in but claims nothing (its page slot
 * taken by something else, a browser that will not open) would otherwise keep
 * its owner's jobs pending for good: only a machine that is down gave them back.
 */
export const OWN_CLOUD_UNCLAIMED_MS = 10 * 60_000;

/**
 * The machine is up, but the job has been held this long and the machine has
 * worked on nothing meanwhile (`lastJobActivityAt`: the newest write to any job
 * it holds or held, null for none). A machine busy on another job keeps the
 * hold: the job waits its turn there.
 */
export function ownCloudHoldUnclaimed(
	args: Record<string, unknown> | null | undefined,
	now: number,
	lastJobActivityAt: number | null,
	waitMs = OWN_CLOUD_UNCLAIMED_MS,
): boolean {
	if (!ownCloudHoldExpired(args, now, waitMs)) return false;
	return lastJobActivityAt == null || now - lastJobActivityAt >= waitMs;
}

/** Args with the hold removed; the rest (session, workerOnly) stays. */
export function releaseHold(args: Record<string, unknown>): Record<string, unknown> {
	const { __instanceId: _pin, instanceId: _named, [OWN_CLOUD_WAIT_ARG]: _since, ...rest } = args;
	return { ...rest, __ownCloudReleased: true };
}

/** A machine of the person's own that the app can call (a Space's /control routes; own-cloud.ts ownCloudControlTargets). */
export interface OwnCloudTarget {
	instanceId: string;
	url: string;
	/** The machine's control token. */
	token: string;
	/** What gets the call past Hugging Face to a private Space (lib/compute/hf-worker-space.ts spacePass); none without a sign-in that sees the Space. */
	pass?: string | null;
}

/**
 * The headers of a call to {@link OwnCloudTarget}. The machine's own key takes the Authorization
 * header, so the pass to a private Space goes as the cookie Hugging Face's own pages use.
 */
export function ownCloudHeaders(target: Pick<OwnCloudTarget, "token" | "pass">): Record<string, string> {
	return {
		Authorization: `Bearer ${target.token}`,
		"Content-Type": "application/json",
		...(target.pass ? { Cookie: `spaces-jwt=${target.pass}` } : {}),
	};
}

/**
 * How a call to {@link OwnCloudTarget} treats a redirect. The person's own machine answers what its
 * owner makes it answer, so it is never followed to another address: the 3xx comes back as an answer
 * that is not ok. Not "error": the hosted site's runtime (Cloudflare Workers) throws on that value
 * before any call goes out.
 */
export const OWN_CLOUD_REDIRECT = "manual";

/** Said when Hugging Face turned a call to a private Space away ({@link spaceTurnedAway}). */
export const OWN_SPACE_TURNED_AWAY =
	"Your Space is private, and Action Editor has no Hugging Face sign-in that can reach it. In Settings → My GPU, connect Hugging Face or press Let Action Editor wake my private Space.";

/** Hugging Face itself turned the call away: a private Space answers a caller it does not know 404, with a page. The machine answers in JSON. */
export function spaceTurnedAway(res: { status: number; headers: Headers }): boolean {
	return res.status === 404 && !/\bjson\b/i.test(res.headers.get("content-type") ?? "");
}

/**
 * A Space's own public address (`https://$SPACE_HOST`, sent when it links):
 * an https origin on *.hf.space, else null. It is kept as the connection's
 * wake address, never in worker_instances.control_url, so fleet-wide work
 * (public page renders, the monitor's pings) never reaches a user's machine.
 */
export function spaceAddress(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		const url = new URL(raw.trim());
		if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
		const name = url.hostname.toLowerCase();
		if (!name.endsWith(".hf.space") || name.length <= ".hf.space".length) return null;
		return url.origin;
	} catch {
		return null;
	}
}

/**
 * Where the app reaches a machine's /control routes: a Space's own address.
 * A Modal wake address is the wake function, not the box, and a RunPod pod
 * has no public port: neither has one.
 */
export function ownCloudControlBase(conn: { host: OwnCloudHost; wakeUrl: string | null }): string | null {
	return conn.host === "hf_space" ? spaceAddress(conn.wakeUrl) : null;
}
