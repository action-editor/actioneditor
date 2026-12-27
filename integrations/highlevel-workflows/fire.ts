/**
 * Calls to HighLevel: firing a trigger at its targetUrl, and resuming a paused
 * action. Server only. Both send the location's own token; HighLevel's docs do
 * not say which auth these addresses check (plan, stage 0), and a token of the
 * installed app is what its other workflow endpoints take.
 */

import { getAgencyTokenForLocation, getValidLocationToken } from "@/lib/ghl";
import { isHighLevelTargetUrl } from "./logic";

const VERSION = "2021-07-28";
const TIMEOUT_MS = 10_000;

export interface PostOutcome {
	ok: boolean;
	status: number;
	error: string;
	/** No answer came in time, so HighLevel may have taken the call. */
	timedOut?: boolean;
}

/** Whose token goes with a call: the location's, or its agency's. */
export type PostAs = "location" | "agency";

async function tokenFor(locationRowId: string | null, as: PostAs): Promise<string | null> {
	if (!locationRowId) return null;
	try {
		return await (as === "agency" ? getAgencyTokenForLocation(locationRowId) : getValidLocationToken(locationRowId));
	} catch (e) {
		console.warn("[highlevel-workflows] no token for location:", e instanceof Error ? e.message : e);
		return null;
	}
}

/** POST JSON to a HighLevel address with the location's token, or its agency's. */
export async function postToHighLevel(url: string, body: unknown, locationRowId: string | null, as: PostAs = "location"): Promise<PostOutcome> {
	if (!isHighLevelTargetUrl(url)) return { ok: false, status: 0, error: "Not a HighLevel address." };
	const token = await tokenFor(locationRowId, as);
	if (as === "agency" && !token) return { ok: false, status: 0, error: "No valid agency connection for this location." };
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Version: VERSION,
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (res.ok) return { ok: true, status: res.status, error: "" };
		const detail = (await res.text().catch(() => "")).slice(0, 300);
		return { ok: false, status: res.status, error: `HighLevel answered ${res.status}${detail ? `: ${detail}` : ""}` };
	} catch (e) {
		const timedOut = e instanceof Error && e.name === "TimeoutError";
		return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e), ...(timedOut ? { timedOut } : {}) };
	}
}

/** HighLevel's resume address, as the developer portal shows it under Pause execution → Show API details. */
export const DEFAULT_RESUME_URL = "https://services.leadconnectorhq.com/workflows-marketplace/actions/resume-action";

/**
 * Where paused actions are resumed: HighLevel's own address, or GHL_WORKFLOW_RESUME_URL when set.
 * "off" turns pausing off: long actions then answer at once with a jobId.
 */
export function resumeUrl(): string | null {
	const set = process.env.GHL_WORKFLOW_RESUME_URL?.trim();
	if (set && set.toLowerCase() === "off") return null;
	const url = set || DEFAULT_RESUME_URL;
	return isHighLevelTargetUrl(url) ? url : null;
}
