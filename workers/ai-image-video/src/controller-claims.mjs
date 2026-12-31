/**
 * controller-claims.mjs — the Clore controller on job lanes v2 (routing
 * design §5 T12): which runner kind it claims as, which of its lanes go
 * through POST /api/worker/claim on a drain tick, and what a lease renew's
 * answer means for the job it holds. controller.mjs does the calls; this file
 * imports only claim-v2-client.mjs, which imports nothing, so a test loads
 * both as they are.
 *
 * The pending reply's `claimV2` (lib/fleet/claim-v2-flags.ts) turns v2 on for
 * one box. The controller then claims its loop lanes in two groups, at the
 * places in the drain tick where it ran them from `comfyJobs` before:
 * - sidecars (svg, blender, language): each job hands the card over itself
 *   (runSidecarJob), so several run in one tick;
 * - Comfy (comfy, compare): the card goes to ComfyUI first, then one job a
 *   tick, as before.
 * No vision lane is asked for. The vision tools a ComfyUI box runs itself
 * (the scheduler's cloreVisionFallback lists media_understand, queue_qc_render
 * and source_index_moments to it while no vision replica is up) have no lane
 * here, so they stay on the v1 path: v1SidecarJobs keeps them.
 *
 * The rows that run come from the claim route. `comfyJobs`, which the pending
 * route still sends every box, only says whether a group has anything to
 * claim this tick, and in which of its lanes: a claim on every tick would
 * add a database call per box every 2 s while a box is idle.
 *
 * The Comfy group claims through v2 only on a box with the Comfy install and
 * every weight the app does not check before it hands a job over (an
 * interview names none; a scene with lines needs Wan S2V, which the app
 * may not have checked). A claimed job already belongs to this box, and the
 * jobs route has no release a runner can call, so a box without them keeps
 * today's offer: it holds what it cannot run and leaves it to the others.
 */

import { CLAIM_MAX_LIMIT, renewStopsJob } from "./claim-v2-client.mjs";

/** The lanes whose jobs each switch the card themselves (runSidecarJob). */
export const SIDECAR_LANES = Object.freeze(["blender", "language"]);

/** The lanes that need ComfyUI up before the claim (runComfyJob). */
export const COMFY_LANES = Object.freeze(["comfy", "compare"]);

/**
 * The tools of each lane the controller claims, as lib/mcp/job-lanes.ts
 * LANE_TOOLS names them (the test holds the two together). `translate` is
 * left out of language: a person's is the tab's, and a HighLevel workflow's is
 * taken the v1 way (v1SidecarJobs), as the claim lanes hold no more than the
 * database's copy of them names.
 */
export const CONTROLLER_LANE_TOOLS = Object.freeze({
	comfy: Object.freeze([
		"editor_generate_image",
		"editor_compose_image",
		"editor_animate_image",
		"editor_generate_mesh",
		"editor_generate_product_mesh",
		"editor_animate_scene",
		"editor_upscale_video",
		"editor_interview",
	]),
	compare: Object.freeze(["editor_compare_media"]),
	blender: Object.freeze(["object_bake_blender", "object_edit_mesh", "set_generate_room"]),
	language: Object.freeze(["clip_generate_ideas", "generate_social_meta", "director_ask"]),
});

/** A Comfy job's beat on an app without the renew branch: every 10 s, as runComfyJob beats a job it claimed itself. */
export const COMFY_BEAT_MS = 10_000;

/** A sidecar job's beat on such an app: every 10 s, the site's check-in interval (lib/mcp/job-staleness.ts MACHINE_CHECKIN_MS). */
export const SIDECAR_BEAT_MS = 10_000;

/** After the claim route said no or did not answer: back to /pending this long (salad-job-loop V2_RETRY_MS). */
export const CLAIM_V2_RETRY_MS = 5 * 60_000;

/**
 * After a claim came back empty while the pending reply listed work (another
 * box took it, or a hold the reply does not show): the same jobs are not
 * claimed again for this long. The Comfy group starts ComfyUI before it
 * claims, so asking every tick would start and stop it every 15 s.
 */
export const EMPTY_CLAIM_COOLDOWN_MS = 60_000;

/**
 * A claim answer can take as long as the route may run (maxDuration 30 s).
 * A reply cut off after the claim went through leaves the job running under
 * this box with no one to run it (Comfy lanes are never adopted), so the
 * controller waits the route out.
 */
export const CLAIM_FETCH_TIMEOUT_MS = 35_000;

/**
 * Jobs whose weights stand in for what the app does not check: an interview
 * (qwen-image, the compose bundle, Wan I2V and S2V) and a scene with a
 * spoken line (Wan S2V). bundlesForComfyJob reads them.
 */
export const COMFY_CLAIM_PROBES = Object.freeze([
	Object.freeze({ tool: "editor_interview", args: Object.freeze({}) }),
	Object.freeze({ tool: "editor_animate_scene", args: Object.freeze({ script: "A line." }) }),
]);

/**
 * The runner kind this controller claims as, from its image family, as
 * lib/mcp/job-lanes.ts runnerKindForMachine reads the box: the ComfyUI image
 * is clore_comfy, the editor box_chrome (box_chrome_light on the 0.6B tier).
 * Null elsewhere (a vision or transcribe image, local dev): it stays on v1.
 */
export function controllerRunnerKind({ family, llmTier } = {}) {
	if (family === "ai-image-video") return "clore_comfy";
	if (family === "browser-editor") return llmTier === "gemma270m" ? "box_chrome_light" : "box_chrome";
	return null;
}

/** The lane of a tool this controller claims, or null. */
export function controllerLaneOf(tool) {
	if (typeof tool !== "string" || !tool) return null;
	for (const [lane, tools] of Object.entries(CONTROLLER_LANE_TOOLS)) {
		if (tools.includes(tool)) return lane;
	}
	return null;
}

/**
 * The listed sidecar jobs this tick runs the v1 way (claim PATCH, then
 * runSidecarJob). On v1 that is all of them. On v2 it is the ones with no
 * controller lane, the vision fallback above: claiming the rest comes from
 * POST /api/worker/claim. The v1 claim and a v2 claim race atomically on
 * status = pending, so both paths can run side by side.
 */
export function v1SidecarJobs(jobs, sidecarPlan) {
	if (!Array.isArray(jobs)) return [];
	if (sidecarPlan === "v1") return jobs;
	return jobs.filter((job) => controllerLaneOf(job?.tool) === null);
}

/** The pending reply's jobs in these lanes: what a group could claim this tick. */
export function hintedJobs(jobs, lanes) {
	if (!Array.isArray(jobs) || !Array.isArray(lanes) || lanes.length === 0) return [];
	return jobs.filter((job) => lanes.includes(controllerLaneOf(job?.tool)));
}

/**
 * The lanes of `lanes` the pending reply lists work in. A group claims only
 * from those, so the claim stays within what the scheduler offered this box
 * this tick (an SVG job is not claimed because a Blender job was listed).
 */
export function hintedLanes(hinted, lanes) {
	if (!Array.isArray(lanes)) return [];
	const named = new Set((Array.isArray(hinted) ? hinted : []).map((job) => controllerLaneOf(job?.tool)));
	return lanes.filter((lane) => named.has(lane));
}

/**
 * Whether this box may claim from the Comfy lanes: the Comfy install is done
 * and every bundle the probe jobs need is on disk. `{ ready, needed, missing }`.
 */
export function comfyClaimReady({ codeReady, bundlesFor, bundleReady }) {
	if (!codeReady) return { ready: false, needed: [], missing: ["the Comfy install"] };
	const needed = [];
	for (const probe of COMFY_CLAIM_PROBES) {
		for (const bundle of bundlesFor(probe) ?? []) {
			if (!needed.includes(bundle)) needed.push(bundle);
		}
	}
	const missing = needed.filter((bundle) => !bundleReady(bundle));
	return { ready: missing.length === 0, needed, missing };
}

/** The bundles a claimed job needs that are not on disk (none, on a box that passed comfyClaimReady, unless its features went stale). */
export function missingBundles(job, { bundlesFor, bundleReady }) {
	return (bundlesFor(job) ?? []).filter((bundle) => !bundleReady(bundle));
}

/**
 * @typedef {{
 *   v2: boolean,
 *   runnerKind: string | null,
 *   sidecar: "v1" | "v2" | "off",
 *   comfy: "v1" | "v2" | "off",
 *   sidecarLanes: string[],
 *   comfyLanes: string[],
 *   note: string | null,
 * }} ClaimPlan
 */

/**
 * This tick's plan: `{ v2, runnerKind, sidecar, comfy, sidecarLanes,
 * comfyLanes, note }`. `sidecar` and `comfy` are "v1" (the pending reply's
 * comfyJobs, exactly as before), "v2" (claimed from those lanes), or "off"
 * (the lanes the app gives this box leave the group out, so nothing of it
 * runs here). `claimV2` is claimV2FromPending's answer for this box.
 *
 * @param {{
 *   claimV2?: { enabled?: boolean, runnerKind?: string, lanes?: string[], reason?: string, mismatch?: boolean } | null,
 *   now?: number,
 *   retryAt?: number,
 *   comfyReady?: boolean,
 *   comfyMissing?: string[],
 * }} [opts]
 * @returns {ClaimPlan}
 */
export function claimPlan({ claimV2, now = Date.now(), retryAt = 0, comfyReady = false, comfyMissing = [] } = {}) {
	const v1 = (note) => ({
		v2: false,
		runnerKind: null,
		sidecar: "v1",
		comfy: "v1",
		sidecarLanes: [],
		comfyLanes: [],
		note,
	});
	if (!claimV2) return v1(null);
	if (claimV2.enabled !== true) return v1(claimV2.reason ?? "this box is not on v2");
	if (now < retryAt) return v1("the claim route said no a moment ago");
	const lanes = Array.isArray(claimV2.lanes) ? claimV2.lanes : [];
	const sidecarLanes = SIDECAR_LANES.filter((lane) => lanes.includes(lane));
	const comfyLanes = COMFY_LANES.filter((lane) => lanes.includes(lane));
	const comfy = comfyLanes.length === 0 ? "off" : comfyReady ? "v2" : "v1";
	const missing = Array.isArray(comfyMissing) ? comfyMissing : [];
	return {
		v2: true,
		runnerKind: claimV2.runnerKind,
		sidecar: sidecarLanes.length > 0 ? "v2" : "off",
		comfy,
		sidecarLanes,
		comfyLanes,
		note:
			comfy === "v1"
				? `until ${missing.length ? missing.join(", ") : "its weights"} ${missing.length === 1 ? "is" : "are"} on disk`
				: null,
	};
}

/**
 * A plan's identity: the controller logs a plan when it differs from the last tick's.
 * @param {ClaimPlan} plan
 */
export function planKey(plan) {
	return [
		plan.v2 ? `v2:${plan.runnerKind}` : "v1",
		`${plan.sidecar}:${plan.sidecarLanes.join(",")}`,
		`${plan.comfy}:${plan.comfyLanes.join(",")}`,
		plan.note ?? "",
	].join("|");
}

/**
 * One log line for a plan.
 * @param {ClaimPlan} plan
 */
export function describePlan(plan) {
	if (!plan.v2) {
		return `claim v2 off${plan.note ? ` (${plan.note})` : ""}: Comfy and sidecar jobs come from /api/worker/pending`;
	}
	const parts = [];
	if (plan.sidecar === "v2") parts.push(`sidecars (${plan.sidecarLanes.join(", ")}) through /api/worker/claim`);
	if (plan.comfy === "v2") parts.push(`Comfy (${plan.comfyLanes.join(", ")}) through /api/worker/claim`);
	if (plan.comfy === "v1") parts.push(`Comfy (${plan.comfyLanes.join(", ")}) from /api/worker/pending ${plan.note}`);
	return `claim v2 on as ${plan.runnerKind}: ${parts.length ? parts.join("; ") : "no lane this controller claims"}`;
}

function jobIds(jobs) {
	return (Array.isArray(jobs) ? jobs : []).map((job) => job?.jobId).filter((id) => typeof id === "string" && id);
}

/** @typedef {{ at: number, ids: string[] }} EmptyClaim */

/**
 * What an empty claim leaves behind for claimDue: when, and the jobs the reply listed then.
 * @param {Array<{ jobId?: string }> | null | undefined} hinted
 * @param {number} [now]
 * @returns {EmptyClaim}
 */
export function emptyClaim(hinted, now = Date.now()) {
	return { at: now, ids: jobIds(hinted) };
}

/**
 * Whether a group claims this tick: the pending reply lists something of it,
 * and the last claim from it was not empty, or was a while ago, or the reply
 * now lists a job it did not list then.
 *
 * @param {{
 *   hinted: Array<{ jobId?: string }> | null | undefined,
 *   lastEmpty?: EmptyClaim | null,
 *   now?: number,
 *   cooldownMs?: number,
 * }} opts
 */
export function claimDue({ hinted, lastEmpty = null, now = Date.now(), cooldownMs = EMPTY_CLAIM_COOLDOWN_MS }) {
	if (!Array.isArray(hinted) || hinted.length === 0) return false;
	if (!lastEmpty) return true;
	if (now - lastEmpty.at >= cooldownMs) return true;
	return jobIds(hinted).some((id) => !lastEmpty.ids.includes(id));
}

/** At most this many claims a tick for a group: one per job the reply lists, within the route's limit. */
export function claimBudget(hinted) {
	const n = Array.isArray(hinted) ? hinted.length : 0;
	return Math.max(0, Math.min(CLAIM_MAX_LIMIT, n));
}

/**
 * What a renew's answer means for the job this box runs, as the Salad job
 * loop reads it (salad-job-loop.mjs onRenewState):
 * - "cancel": the X on its row; job-cancel.mjs stops the work;
 * - "stop": another holder has it, or the row is done or gone: stop this copy;
 * - "note": the row is paused or failed by someone else; the job runs on, and
 *   this is said once per change;
 * - "recovered": ok after failed renews;
 * - "none".
 *
 * @param {string} state
 * @param {{ previous?: string | null, failedBefore?: number }} [opts]
 * @returns {"none" | "recovered" | "cancel" | "stop" | "note"}
 */
export function leaseStateAction(state, { previous = null, failedBefore = 0 } = {}) {
	if (state === "ok") return failedBefore > 0 ? "recovered" : "none";
	if (state === "cancelled") return "cancel";
	if (renewStopsJob(state)) return "stop";
	return state === previous ? "none" : "note";
}

/** The Comfy job count runtimePackCanApply reads: the pending reply's, plus the jobs this box holds a v2 lease on. */
export function packComfyJobCount(comfyJobs, held = 0) {
	const listed = Array.isArray(comfyJobs) ? comfyJobs.length : 0;
	const leased = Number.isInteger(held) && held > 0 ? held : 0;
	return listed + leased;
}
