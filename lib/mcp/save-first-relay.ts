/**
 * The relay's half of "a render saves its template's session first"
 * (lib/mcp/save-first.ts): find the pages holding a session of the template,
 * queue a save pinned to each, and wait for the answers, all at once, within
 * SAVE_FIRST_CLAIM_MS for a page to pick its save up and SAVE_FIRST_DONE_MS in
 * all. A page that is probably gone, or was in the background with nothing
 * unsaved, has SAVE_FIRST_QUIET_CLAIM_MS, and none once another page has
 * answered with the template saved (holderUnhurried). A save no page picked up
 * is taken back (status error, only while still pending), so it cannot land
 * after the render it was for.
 *
 * The save job is pinned to the page's claim id (`__deviceId`), and to its
 * session too when the registry pairs one: the box scheduler leaves a job
 * pinned to a page alone (isPinnedToRealm), so it is never handed to a box or
 * retried there.
 *
 * The same job, with PARK_FOR_ARG, has the only tab that could take a render
 * save and park the session it holds of another template
 * (parkSessionForRender); without waiting, it saves the template the editor on
 * screen shows when another one renders (saveOnScreenOthers); and a Generate
 * run saves the sessions of every template it renders (saveRunTemplatesFirst).
 */

import { assignedSlotsForNode, slotsFromGenerateArgs } from "@/lib/bulk-generate/generate-selection";
import { composeMergeData, composeMergeDataForIds, ensureGroupMergeImports } from "@/lib/bulk-generate/merge-imports";
import { type BulkGenerateConfig, normalizeBulkGenerate, selectedGroup } from "@/lib/bulk-generate/types";
import { PRESENCE_WINDOW_MS } from "@/lib/fleet/types";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { PAGE_RUNNER_COLUMNS, type PageRow, pagesSharingWorkWith, parkCandidates } from "./page-runner";
import {
	MAX_PARK_ATTEMPTS,
	MAX_RUN_SAVE_HOLDERS,
	onScreenOtherHolders,
	type ParkForRenderOutcome,
	parkForRenderArgs,
	parkOutcomeOf,
	type RunSaveOutcome,
	SAVE_FIRST_BUSY,
	SAVE_FIRST_POLL_MS,
	SAVE_FIRST_PRESENCE_MS,
	SAVE_FIRST_SUPERSEDED,
	SAVE_FOR_RENDER_TOOL,
	type SaveFirstOutcome,
	type SessionHolder,
	saveFirstStep,
	saveForRenderArgs,
	sessionHolders,
} from "./save-first";

type Supabase = ReturnType<typeof getServiceSupabase>;

interface JobDeps {
	supabase: Supabase;
	userId: string;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

interface SaveFirstDeps extends JobDeps {
	templateId: string;
	/** The page asking, which saves its own session itself (the in-app Director's render in its tab). */
	skipDeviceId?: string | null;
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The user's open pages that can be asked to save. The save carries no workflow stamp, so a page on
 * a HighLevel workflow machine never takes it (page-runner.ts): asking one would only spend the wait.
 */
function pagesToAsk<T extends { device_id?: unknown; capabilities?: unknown }>(rows: readonly T[] | null, skipDeviceId?: string | null): T[] {
	return pagesSharingWorkWith(null, rows ?? []).filter((row) => !skipDeviceId || row.device_id !== skipDeviceId);
}

/** The save job's row, as the wait reads it. */
type JobRow = { status?: unknown; result?: unknown; error?: unknown };

/** What the waits on one template's pages share: whether one has answered with it saved. */
type TemplateWait = { settled: boolean };

/**
 * Ask each page holding `templateId` to save it, all at once. Once one answers
 * with it saved (saved, or nothing unsaved), the others that are probably gone
 * or had nothing unsaved in the background are not waited for any more
 * (saveFirstStep `settled`).
 */
async function askHolders(
	deps: JobDeps,
	templateId: string,
	holders: readonly SessionHolder[],
	wait: TemplateWait = { settled: false },
): Promise<SaveFirstOutcome[]> {
	return Promise.all(
		holders.map(async (holder) => {
			const { outcome } = await runOnHolder(deps, holder, saveForRenderArgs(templateId, holder), wait);
			if (outcome.kind === "saved" || outcome.kind === "unchanged") wait.settled = true;
			return outcome;
		}),
	);
}

/**
 * Save every page's session of `templateId` before it renders. Null when no
 * page holds one (or the reads failed: the render goes ahead as before);
 * otherwise each page's outcome, which the render's result reports together
 * (saveFirstVerdict).
 */
export async function saveSessionHoldersFirst(deps: SaveFirstDeps): Promise<SaveFirstOutcome[] | null> {
	const now = deps.now ?? Date.now;
	let holders: SessionHolder[];
	try {
		const asked = now();
		const since = new Date(asked - SAVE_FIRST_PRESENCE_MS).toISOString();
		const [presence, sessions] = await Promise.all([
			deps.supabase
				.from("device_sessions")
				.select("device_id, capabilities, last_seen_at")
				.eq("user_id", deps.userId)
				.is("disconnected_at", null)
				.gte("last_seen_at", since),
			deps.supabase
				.from("editor_sessions")
				.select("id, device_id, status")
				.eq("user_id", deps.userId)
				.eq("template_id", deps.templateId)
				.neq("status", "closed"),
		]);
		if (presence.error || sessions.error) return null;
		holders = sessionHolders({
			templateId: deps.templateId,
			presence: pagesToAsk(presence.data, deps.skipDeviceId),
			sessions: sessions.data ?? [],
			now: asked,
		});
	} catch {
		return null;
	}
	if (holders.length === 0) return null;
	return askHolders(deps, deps.templateId, holders);
}

/**
 * Queue SAVE_FOR_RENDER_TOOL with `args` pinned to the holder's page and wait
 * for its answer within the save's bounds. `answer`: the page's result, when
 * it finished. `wait`: shared with the other pages asked to save the same
 * template.
 */
async function runOnHolder(
	deps: JobDeps,
	holder: SessionHolder,
	args: Record<string, unknown>,
	wait?: TemplateWait,
): Promise<{ outcome: SaveFirstOutcome; answer: unknown }> {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const { sessionId, onScreen } = holder;
	// A Busy page holds agent work until the person switches back; waiting on it
	// would only spend the claim bound.
	if (holder.busy) return { outcome: { kind: "not-saved", sessionId, onScreen, reason: SAVE_FIRST_BUSY, remedy: true }, answer: null };
	let jobId: string;
	try {
		const { data, error } = await deps.supabase
			.from("mcp_jobs")
			.insert({
				user_id: deps.userId,
				tool: SAVE_FOR_RENDER_TOOL,
				args,
				status: "pending",
				attempts: 0,
			})
			.select("id")
			.single();
		if (error || !data?.id) throw new Error(error?.message ?? "no job id");
		jobId = String(data.id);
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		return {
			outcome: { kind: "not-saved", sessionId, onScreen, reason: `its save could not be queued (${why})`, remedy: true },
			answer: null,
		};
	}
	const started = now();
	let claimed = false;
	for (;;) {
		await sleep(SAVE_FIRST_POLL_MS);
		let row: JobRow | null = null;
		try {
			const read = await deps.supabase
				.from("mcp_jobs")
				.select("status, result, error")
				.eq("id", jobId)
				.maybeSingle();
			row = (read.data as JobRow | null) ?? null;
		} catch {
			row = null;
		}
		const step = saveFirstStep({ row, elapsedMs: now() - started, claimed, holder, settled: wait?.settled });
		if (step.kind === "wait") {
			claimed = step.claimed;
			continue;
		}
		if (step.kind === "done") return { outcome: step.outcome, answer: row?.status === "done" ? row.result : null };
		if (!step.cancel) return { outcome: step.outcome, answer: null };
		let taken = false;
		try {
			const cancelled = await deps.supabase
				.from("mcp_jobs")
				.update({ status: "error", error: SAVE_FIRST_SUPERSEDED, updated_at: new Date(now()).toISOString() })
				.eq("id", jobId)
				.eq("status", "pending")
				.select("id")
				.maybeSingle();
			taken = !!cancelled.data;
		} catch {
			taken = false;
		}
		if (taken) return { outcome: step.outcome, answer: null };
		// A page took it between the read and the take-back: wait for it, within the bound.
		claimed = true;
	}
}

/**
 * No page of the user's could take this saved-template render: ask the tabs
 * whose one objection is the session they hold of another template
 * (page-runner.ts parkCandidates) to save it and park it, one at a time, up to
 * MAX_PARK_ATTEMPTS. Null when no tab is such a candidate (or the reads
 * failed); otherwise the first park, or the last refusal.
 */
export async function parkSessionForRender(
	deps: JobDeps & { tool: string; args: Record<string, unknown> },
): Promise<ParkForRenderOutcome | null> {
	const templateId = text(deps.args.templateId);
	if (!templateId) return null;
	const now = deps.now ?? Date.now;
	let candidates: ReturnType<typeof parkCandidates>;
	let held: Array<{ sessionId: string | null; deviceId: string | null; templateId: string | null }>;
	try {
		const since = new Date(now() - PRESENCE_WINDOW_MS).toISOString();
		const [rows, live] = await Promise.all([
			deps.supabase
				.from("device_sessions")
				.select(PAGE_RUNNER_COLUMNS)
				.eq("user_id", deps.userId)
				.is("disconnected_at", null)
				.gte("last_seen_at", since),
			deps.supabase
				.from("editor_sessions")
				.select("id, device_id, template_id")
				.eq("user_id", deps.userId)
				.eq("status", "live"),
		]);
		if (rows.error || live.error) return null;
		held = (live.data ?? []).map((row) => ({
			sessionId: text(row.id),
			deviceId: text(row.device_id),
			templateId: text(row.template_id),
		}));
		candidates = parkCandidates({
			tool: deps.tool,
			args: deps.args,
			rows: (rows.data ?? []) as unknown as PageRow[],
			userId: deps.userId,
			now: now(),
			held,
		});
	} catch {
		return null;
	}
	let last: ParkForRenderOutcome | null = null;
	for (const candidate of candidates.slice(0, MAX_PARK_ATTEMPTS)) {
		// The session named in what is said; the job is pinned to the page only (parkForRenderArgs).
		const sessionId = held.find((s) => s.deviceId === candidate.deviceId && s.templateId === candidate.templateId)?.sessionId ?? null;
		const holder: SessionHolder = { deviceId: candidate.deviceId, sessionId, busy: false, onScreen: false };
		const { outcome, answer } = await runOnHolder(
			deps,
			holder,
			parkForRenderArgs(candidate.templateId, candidate.deviceId, templateId),
		);
		last = parkOutcomeOf(candidate.templateId, outcome, answer);
		if (last.kind === "parked") return last;
	}
	return last;
}

/**
 * A render of `templateId` saves the template the editor on screen shows when
 * it is another one, and does not wait: the render goes elsewhere as before
 * (the screen is never replaced), and the page answers in its own time.
 * Never throws.
 */
export async function saveOnScreenOthers(deps: JobDeps & { templateId: string }): Promise<void> {
	try {
		const now = deps.now ?? Date.now;
		const since = new Date(now() - SAVE_FIRST_PRESENCE_MS).toISOString();
		const presence = await deps.supabase
			.from("device_sessions")
			.select("device_id, capabilities")
			.eq("user_id", deps.userId)
			.is("disconnected_at", null)
			.gte("last_seen_at", since);
		if (presence.error) return;
		const others = onScreenOtherHolders({ templateId: deps.templateId, presence: pagesToAsk(presence.data) });
		await Promise.all(others.map(({ templateId, holder }) => runOnHolder(deps, holder, saveForRenderArgs(templateId, holder))));
	} catch {
		// Best-effort: the render does not depend on it.
	}
}

/**
 * The templates a Generate run renders, from the pipeline's saved settings, as
 * the run's page picks them (BulkGenerateSection runRelay, run-merge.ts): the
 * `slots` / `groupIds` named, else the group named (`groupId`, a folder's
 * videos) or the selected one; each slot's group template, then the forks
 * the group's Merge Data rows put in its place (`row.templatesByRatio`). A
 * CSV the call supplies (its text, or `csv: true` from a page that imported
 * it) brings rows of its own, with no forks. Every row is read, not only the
 * range the run renders: saving one more template is harmless.
 */
export function generateRunTemplateIds(tool: string, args: Record<string, unknown> | null | undefined, settings: unknown): string[] {
	const a = args ?? {};
	const bulk = settings && typeof settings === "object" ? (settings as { bulkGenerate?: BulkGenerateConfig }).bulkGenerate : undefined;
	const config = normalizeBulkGenerate(bulk);
	const groups = config.groups ?? [];
	const named = text(a.groupId);
	const node = (named ? groups.find((g) => g.id === named) : undefined) ?? selectedGroup(config);
	const slots = slotsFromGenerateArgs(a, groups) ?? assignedSlotsForNode(node, groups);
	const rowsFromCsv = tool === "generate_videos_from_csv" && (a.csv === true || !!text(a.csv) || !!text(a.fileUrl));
	const importIds = Array.isArray(a.importIds) ? a.importIds.filter((id): id is string => typeof id === "string") : null;
	const masters: string[] = [];
	const forks: string[] = [];
	for (const slot of slots) {
		const group = groups.find((g) => g.id === slot.groupId);
		const master = text(group?.templatesByRatio?.[slot.ratioId]);
		if (master && !masters.includes(master)) masters.push(master);
		if (!group || rowsFromCsv) continue;
		const imports = ensureGroupMergeImports(group);
		const rows = (importIds ? composeMergeDataForIds(imports, importIds) : composeMergeData(imports)).rows;
		for (const row of rows) {
			const fork = text(row.templatesByRatio?.[slot.ratioId]);
			if (fork && !forks.includes(fork)) forks.push(fork);
		}
	}
	return [...masters, ...forks.filter((id) => !masters.includes(id))];
}

/** Template ids read per run: a run renders a handful of templates, and forks are rare. */
const MAX_RUN_TEMPLATES = 100;

/**
 * Save the sessions of the templates a Generate run renders before it is
 * queued: the run reads each template from the server, so a session's unsaved
 * work would be missing from every video. Light reads: the pipeline's settings
 * by id, then the user's presence and the open sessions of those templates.
 * Null when no page holds one (or a read failed: the run goes ahead as before).
 * A run a page starts (app/api/mcp/save-first) also names the templates it
 * renders, from the settings it has open, and is itself left out: it saves its
 * own session (save-before-generate.ts).
 */
export async function saveRunTemplatesFirst(
	deps: JobDeps & {
		tool: string;
		args: Record<string, unknown>;
		/** The templates the run's page renders, by its own settings (newer than the saved ones, if anything). */
		templateIds?: readonly string[];
		/** The run's page. */
		skipDeviceId?: string | null;
	},
): Promise<RunSaveOutcome[] | null> {
	const pipelineId = text(deps.args.pipelineId);
	const named = (deps.templateIds ?? []).map(text).filter((id): id is string => !!id);
	if (!pipelineId && named.length === 0) return null;
	const now = deps.now ?? Date.now;
	const work: Array<{ templateId: string; holder: SessionHolder }> = [];
	try {
		let resolved: string[] = [];
		if (pipelineId) {
			const pipeline = await deps.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.maybeSingle();
			if ((pipeline.error || !pipeline.data) && named.length === 0) return null;
			if (pipeline.data) resolved = generateRunTemplateIds(deps.tool, deps.args, pipeline.data.generation_settings);
		}
		const ids = [...new Set([...named, ...resolved])].slice(0, MAX_RUN_TEMPLATES);
		if (ids.length === 0) return null;
		const asked = now();
		const since = new Date(asked - SAVE_FIRST_PRESENCE_MS).toISOString();
		const [presence, sessions] = await Promise.all([
			deps.supabase
				.from("device_sessions")
				.select("device_id, capabilities, last_seen_at")
				.eq("user_id", deps.userId)
				.is("disconnected_at", null)
				.gte("last_seen_at", since),
			deps.supabase
				.from("editor_sessions")
				.select("id, device_id, status, template_id")
				.eq("user_id", deps.userId)
				.in("template_id", ids)
				.neq("status", "closed"),
		]);
		if (presence.error || sessions.error) return null;
		const pages = pagesToAsk(presence.data, deps.skipDeviceId);
		for (const templateId of ids) {
			const holders = sessionHolders({
				templateId,
				presence: pages,
				sessions: (sessions.data ?? []).filter((s) => s.template_id === templateId),
				now: asked,
			});
			for (const holder of holders) {
				if (work.length < MAX_RUN_SAVE_HOLDERS) work.push({ templateId, holder });
			}
		}
	} catch {
		return null;
	}
	if (work.length === 0) return null;
	// One wait per template: a page saving one template says nothing of another's.
	const waits = new Map<string, TemplateWait>();
	return Promise.all(
		work.map(async ({ templateId, holder }) => {
			const wait = waits.get(templateId) ?? { settled: false };
			waits.set(templateId, wait);
			const [outcome] = await askHolders(deps, templateId, [holder], wait);
			return { templateId, outcome };
		}),
	);
}
