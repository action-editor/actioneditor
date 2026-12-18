/**
 * A vision job the backend could not finish runs in the user's own tab.
 *
 * The relay routes media_understand, the layout QC and the compare to a box
 * when one is live (lib/mcp/understand-route.ts). When that box then fails
 * the job (claimed and errored, died mid-run, or never claimed it at all) the
 * work used to wait for another box: a worker-only retry, or an hour on the
 * queue. Every one of those tools has a tab handler
 * (packages/actioneditor-editor/services/browser-understand.ts, browser-qc.ts,
 * browser-compare.ts), so when a connected desktop of the user's can hold the
 * models the retry is offered to the tab instead, stamped like a tab-routed
 * job (`__browserIndex`): the tab claims it, and a box may still take it
 * after the grace window (app/api/worker/pending/route.ts).
 *
 * Two entry points:
 * - `tabVisionFallbackArgs`: the retry's args, used by the stale-job and
 *   errored-job retries (lib/mcp/job-staleness.ts, the pending route).
 * - `unclaimedPastFallback`: a box-routed job nobody claimed in two minutes
 *   is re-stamped in place for the tab by the tab's own job list
 *   (app/api/mcp/jobs/route.ts). A healthy box claims in seconds; the
 *   editor's Chrome has its 45 s grace first (lib/fleet/editor-vision-fallback.ts).
 *
 * Pure except `tabVisionFallback`, which reads the user's online devices.
 */

import type { getServiceSupabase } from "@/lib/supabase/service";
import type { DeviceCapabilities } from "./device-capability-routing";
import { onlineDeviceCapabilities } from "./online-devices";
import { TAB_VISION_TOOLS, tabCanUnderstand, tabUnderstandMode } from "./understand-route";

/** A box-routed vision job unclaimed this long is offered to the tab. */
export const VISION_TAB_FALLBACK_MS = 2 * 60_000;

/** Set on a job the fallback moved to the tab, for logs and the job's story. */
export const TAB_FALLBACK_ARG = "__tabFallback";

export interface VisionJobLike {
	tool: string;
	args: Record<string, unknown> | null | undefined;
}

function pinned(args: Record<string, unknown>): boolean {
	for (const key of ["__instanceId", "instanceId"]) {
		const v = args[key];
		if (typeof v === "string" && v.trim()) return true;
	}
	return false;
}

/**
 * The job has a tab handler and is not already the tab's: a vision tool in a
 * mode a tab answers (or a scene timeline), not offered to the tab yet, not
 * pinned to a box. A pinned job stays with its box; the retry paths drop a
 * dead pin before asking (lib/fleet/retry-pin.ts).
 */
export function tabVisionFallbackEligible(job: VisionJobLike): boolean {
	const args = job.args ?? {};
	if (!TAB_VISION_TOOLS.includes(job.tool)) return false;
	if (args.__browserIndex === true || args.__tabOnly === true) return false;
	if (pinned(args)) return false;
	if (job.tool !== "media_understand") return true;
	return args.clipTimeline === true || tabUnderstandMode(args.mode ?? "describe");
}

/** One of the user's connected desktops can hold this tool's models right now. */
export function deviceHoldsVision(devices: (DeviceCapabilities | null)[], tool: string): boolean {
	return devices.some((d) => tabCanUnderstand(d, tool));
}

/**
 * The job's args stamped for the tab: the box-only marks go, the tab offer
 * (`__browserIndex`) comes, and nothing else changes, so the tab handler sees
 * the same request the box did.
 */
export function tabVisionFallbackArgs(args: Record<string, unknown> | null | undefined): Record<string, unknown> {
	const {
		__workerOnly: _worker,
		__sidecarJob: _sidecar,
		__comfyJob: _comfy,
		__editorVision: _editor,
		__chromeIndex: _chromeIndex,
		__chromeUnderstand: _chrome,
		...rest
	} = args ?? {};
	return { ...rest, __browserIndex: true, preferContainer: false, [TAB_FALLBACK_ARG]: true };
}

/** A pending box-routed job has sat unclaimed past the fallback window. */
export function unclaimedPastFallback(createdAt: string | number | null | undefined, now = Date.now()): boolean {
	const created = typeof createdAt === "number" ? createdAt : Date.parse(String(createdAt ?? ""));
	return Number.isFinite(created) && now - created >= VISION_TAB_FALLBACK_MS;
}

/**
 * The tab's args for a vision job the backend failed, or null when the job
 * has no tab handler or no connected desktop of the user's can hold it.
 */
export async function tabVisionFallback(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	job: VisionJobLike,
): Promise<Record<string, unknown> | null> {
	if (!tabVisionFallbackEligible(job)) return null;
	const devices = await onlineDeviceCapabilities(supabase, userId);
	if (!deviceHoldsVision(devices, job.tool)) return null;
	return tabVisionFallbackArgs(job.args);
}
