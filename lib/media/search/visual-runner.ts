/**
 * Who can embed a looks-like query, and what to say when nobody does.
 *
 * media_search `visual:true` needs the query as a CLIP ViT-B/32 vector, the
 * model every file's windows are made with. A box with the CLIP files
 * (`segments_clip`: the Salad vision replicas) embeds it on its
 * POST /control/embed-text: the text encoder on its CPU, outside the one job
 * slot, so a search does not wait behind an hours-long index (2026-11-09:
 * both replicas held index jobs for 7 and 12 hours, and every queued search
 * was dropped after 25 s). With no such box, or none that answers, one
 * `source_search_vision` job is queued for the user's tab or an editor box's
 * Chrome with a short claim budget; still unclaimed after it, the job is
 * dropped and the other matches come back with a note saying why.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	busyVisionSince,
	EDITOR_VISION_TOOLS,
	type EditorVisionMachine,
	segmentBoxSees,
	visionAnswerers,
} from "@/lib/fleet/editor-vision-fallback";
import { OWN_CLOUD_WAIT_ARG } from "@/lib/fleet/own-cloud-hosts";
import { PRESENCE_WINDOW_MS } from "@/lib/fleet/types";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { SEGMENT_CLIP_DIM, SEGMENT_CLIP_MODEL } from "@/lib/source/vision/segments";

/** How long the search waits for a machine to claim the query embedding. */
export const VISUAL_CLAIM_BUDGET_MS = 25_000;

/** The boxes that could embed one query. */
export interface VisualRunnerView {
	/** Live boxes with the CLIP files. */
	live: number;
	/** Of those, the ones not running another vision job. */
	idle: number;
}

/**
 * The live and idle boxes that answer a sentence-window search themselves.
 * The tab and the editor's Chrome are not counted here: they take it through
 * the relay's own route (lib/mcp/index-route.ts).
 */
export function boxRunnerView(
	machines: EditorVisionMachine[],
	busy: ReadonlySet<string> | ReadonlyMap<string, unknown>,
	now: number,
): VisualRunnerView {
	const answerers = visionAnswerers({ tool: "source_search_vision", args: {} }, machines, now);
	return {
		live: answerers.length,
		idle: answerers.filter((m) => !busy.has(m.instanceId)).length,
	};
}

/** How long the search waits for a replica to embed the query directly. */
export const DIRECT_EMBED_TIMEOUT_MS = 20_000;

/** A replica's control endpoint, as the search calls it. */
export interface EmbedTarget {
	url: string;
	token: string;
}

/** A direct query embedding, or why there is none. */
export type DirectEmbedOutcome = { embedding: number[] } | { error: string };

type ControlMachine = EditorVisionMachine & { controlUrl?: string | null; controlToken?: string | null };

/**
 * The control endpoints of the live boxes with the CLIP files, one per URL
 * (the Salad gateway URL is shared by every replica of a group and routes to
 * any of them), busy ones included: the embed route runs beside the job slot.
 * Never a HighLevel workflow machine: it runs only jobs stamped for it.
 */
export function clipEmbedTargets(
	machines: ControlMachine[],
	now: number,
	tokenFor: (m: ControlMachine) => string | null,
): EmbedTarget[] {
	const out: EmbedTarget[] = [];
	const seen = new Set<string>();
	for (const m of machines) {
		if (isWorkflowMachineId(m.instanceId)) continue;
		if (!m.enabled || !(m.status === "ready" || m.status === "degraded")) continue;
		if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) continue;
		if (!segmentBoxSees(m)) continue;
		const url = (m.controlUrl ?? "").trim().replace(/\/$/, "");
		const token = tokenFor(m);
		if (!url || !token || seen.has(url)) continue;
		seen.add(url);
		out.push({ url, token });
	}
	return out;
}

/**
 * Embed a query on the first target that answers with a CLIP vector. Never
 * throws: the caller falls back to the queued job.
 */
export async function embedClipQueryDirect(
	query: string,
	targets: EmbedTarget[],
	opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<DirectEmbedOutcome> {
	const doFetch = opts.fetch ?? fetch;
	const dim = SEGMENT_CLIP_DIM;
	let last = "no live box with the CLIP files has a control URL";
	for (const target of targets) {
		try {
			const res = await doFetch(`${target.url}/control/embed-text`, {
				method: "POST",
				headers: { Authorization: `Bearer ${target.token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ query, model: SEGMENT_CLIP_MODEL }),
				signal: AbortSignal.timeout(opts.timeoutMs ?? DIRECT_EMBED_TIMEOUT_MS),
			});
			const data = (await res.json().catch(() => ({}))) as { embedding?: unknown; error?: unknown; model?: unknown };
			const embedding = data.embedding;
			if (
				res.ok &&
				data.model === SEGMENT_CLIP_MODEL &&
				Array.isArray(embedding) &&
				embedding.length === dim &&
				embedding.every((n) => typeof n === "number" && Number.isFinite(n))
			) {
				return { embedding: embedding as number[] };
			}
			last =
				res.status === 404
					? "the vision replica has no embed route yet (older image)"
					: typeof data.error === "string" && data.error.trim()
						? data.error.trim()
						: `the vision replica answered http ${res.status}`;
		} catch (e) {
			last = `the vision replica did not answer (${e instanceof Error ? e.message : String(e)})`;
		}
	}
	return { error: last };
}

/** Embed a query on a live box's control route; loads the fleet itself. */
export async function embedClipQueryOnFleet(supabase: SupabaseClient, query: string): Promise<DirectEmbedOutcome> {
	try {
		const { controlAuthFor, loadMachines } = await import("@/lib/fleet/registry");
		const machines = await loadMachines(supabase as Parameters<typeof loadMachines>[0]);
		const targets = clipEmbedTargets(machines, Date.now(), (m) => controlAuthFor({ controlToken: m.controlToken ?? null }));
		return await embedClipQueryDirect(query, targets);
	} catch (e) {
		return { error: `fleet read failed (${e instanceof Error ? e.message : String(e)})` };
	}
}

/** The note for a looks-like pass that got no runner. */
export function visualSkipReason(view: VisualRunnerView | null): string {
	const head = "looks-like part skipped";
	const waited = `within ${VISUAL_CLAIM_BUDGET_MS / 1000} s`;
	if (view && view.live > 0 && view.idle === 0) {
		return `${head}: no machine free for the query embedding ${waited} (${view.live} vision box${view.live === 1 ? " is" : "es are"} busy with other jobs and did not answer directly); open the app in a signed-in tab, or try again later`;
	}
	return `${head}: no browser or box claimed the query embedding ${waited} (open the app in a signed-in tab, or try again when a vision or editor box is free)`;
}

/**
 * Why some indexed files were left out of a looks-like pass: their windows
 * were made by the model CLIP replaced, and nothing reads those any more.
 * Undefined when none were.
 */
export function skippedFilesNote(skipped: number): string | undefined {
	if (!(skipped > 0)) return undefined;
	const it = skipped === 1 ? "it" : "them";
	return `${skipped} file${skipped === 1 ? " was" : "s were"} indexed with the retired looks-like model and left out; run the Vision Index on ${it} again to include ${it}`;
}

/** The fleet view for a query embedding, or null when it cannot be read. */
export async function loadBoxRunnerView(supabase: SupabaseClient, userId: string): Promise<VisualRunnerView | null> {
	try {
		const { loadMachinesFor } = await import("@/lib/fleet/registry");
		const [machines, running] = await Promise.all([
			loadMachinesFor(supabase as Parameters<typeof loadMachinesFor>[0], userId),
			supabase
				.from("mcp_jobs")
				.select("instance_id, started_at")
				.eq("status", "running")
				.in("tool", [...EDITOR_VISION_TOOLS])
				.not("instance_id", "is", null)
				.limit(50),
		]);
		return boxRunnerView(machines, busyVisionSince(running.data ?? []), Date.now());
	} catch (e) {
		console.warn("[media_search] fleet read for the looks-like pass failed", e);
		return null;
	}
}

/**
 * End the job with `reason` if no machine has claimed it yet. True when it was
 * dropped; false when a machine got it first (the claim is atomic, so this
 * never races a runner), the row is gone, or the job is held for the person's
 * own cloud machine. That one answers it late: a pod the site cannot call asks
 * once a minute while it is idle (lib/fleet/quiet.ts), and a Space that sleeps
 * has to start first.
 */
export async function dropUnclaimedJob(
	supabase: SupabaseClient,
	jobId: string,
	reason: string,
): Promise<boolean> {
	const now = new Date().toISOString();
	const { data, error } = await supabase
		.from("mcp_jobs")
		.update({ status: "error", error: reason, updated_at: now, finished_at: now })
		.eq("id", jobId)
		.eq("status", "pending")
		.is(`args->>${OWN_CLOUD_WAIT_ARG}`, null)
		.select("id")
		.maybeSingle();
	if (error) {
		console.warn("[media_search] could not drop the unclaimed looks-like job", error.message);
		return false;
	}
	return Boolean(data);
}

/**
 * The reason a database read failed, in words a caller can act on: a
 * statement timeout says the database was too slow this time, not that the
 * comparison is broken.
 */
export function describeSearchFailure(error: unknown): string {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	if (/statement timeout|canceling statement/i.test(message)) {
		const fn = /^([a-z_]+):/.exec(message)?.[1];
		return `the database timed out${fn ? ` in ${fn}` : ""} (over 8 s); try again`;
	}
	if (error instanceof Error && error.name === "TimeoutError") return "the look-alike store did not answer in time; try again";
	if (/aborted due to timeout/i.test(message)) return "the look-alike store did not answer in time; try again";
	return message.trim() || "unknown error";
}

/** A Postgres statement timeout, which a second try usually gets past (the pages are warm). */
export function isStatementTimeout(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return /statement timeout|canceling statement/i.test(message);
}
