/**
 * Auto generation for the Claude artifact, while its tab is open.
 *
 * The account's Auto schedule is woken by our server, which the artifact cannot
 * reach. Here the page keeps the schedule itself: each pipeline that has it on
 * gets a run every few hours for as long as the tab stays open. A run is what a
 * person would press by hand:
 *
 * 1. open the pipeline's Generate tab (the editor's own pipeline switch);
 * 2. Generate Ideas Now: Claude writes ideas from the pipeline's documents;
 * 3. Make videos: each idea becomes a slideshow template group;
 * 4. Generate: those groups render here and land in Publish as posts.
 *
 * Steps 2 and 3 run in the Generate tab's ideas panel, which registers itself
 * below while it is mounted; step 4 is the Generate section's own run.
 *
 * Settings live in this browser only (localStorage), so a pipeline taken to
 * the website or desktop app does not bring a schedule its server would run.
 */

const STORAGE_KEY = "ae_artifact_auto_schedule";
const CHANGED_EVENT = "ae-artifact-auto-schedule-changed";
const TICK_MS = 60_000;

export const AUTO_EVERY_HOURS = [1, 2, 3, 6, 12, 24] as const;
export const DEFAULT_AUTO_EVERY_HOURS = 6;

export type AutoRunResult =
	| { kind: "videos"; ideas: number; videos: number }
	| { kind: "noIdeas" }
	| { kind: "noDocs" }
	| { kind: "failed"; error: string };

export interface AutoSchedule {
	enabled: boolean;
	everyHours: number;
	/** When it was switched on: the first run is one interval after this. */
	enabledAt?: number;
	/** When the last run started (a failed run still counts, so it waits a full interval). */
	lastRunAt?: number;
	lastResult?: AutoRunResult;
}

type ScheduleMap = Record<string, AutoSchedule>;

function readAll(): ScheduleMap {
	try {
		const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
		return raw && typeof raw === "object" ? (raw as ScheduleMap) : {};
	} catch {
		return {};
	}
}

function writeAll(next: ScheduleMap): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
	} catch {
		/* storage full or blocked: the schedule lasts for this visit only */
	}
	try {
		window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
	} catch {
		/* no window */
	}
}

export function normalizeEveryHours(n: unknown): number {
	const v = Number(n);
	return (AUTO_EVERY_HOURS as readonly number[]).includes(v) ? v : DEFAULT_AUTO_EVERY_HOURS;
}

export function loadAutoSchedule(pipelineId: string): AutoSchedule {
	const entry = readAll()[pipelineId];
	return {
		enabled: entry?.enabled === true,
		everyHours: normalizeEveryHours(entry?.everyHours),
		...(entry?.enabledAt ? { enabledAt: entry.enabledAt } : {}),
		...(entry?.lastRunAt ? { lastRunAt: entry.lastRunAt } : {}),
		...(entry?.lastResult ? { lastResult: entry.lastResult } : {}),
	};
}

export function saveAutoSchedule(pipelineId: string, patch: Partial<AutoSchedule>): AutoSchedule {
	const all = readAll();
	const prev = loadAutoSchedule(pipelineId);
	const next: AutoSchedule = { ...prev, ...patch, everyHours: normalizeEveryHours(patch.everyHours ?? prev.everyHours) };
	if (patch.enabled === true && !prev.enabled) next.enabledAt = Date.now();
	all[pipelineId] = next;
	writeAll(all);
	return next;
}

export function subscribeAutoSchedule(fn: () => void): () => void {
	window.addEventListener(CHANGED_EVENT, fn);
	const onStorage = (e: StorageEvent) => {
		if (e.key === STORAGE_KEY) fn();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(CHANGED_EVENT, fn);
		window.removeEventListener("storage", onStorage);
	};
}

/** When the next run is due, or null when the schedule is off. */
export function nextAutoRunAt(s: AutoSchedule, now = Date.now()): number | null {
	if (!s.enabled) return null;
	// From the later of the last run and switching on: switched off and on again, it waits a full interval.
	const base = Math.max(s.lastRunAt ?? 0, s.enabledAt ?? 0) || now;
	return base + s.everyHours * 3_600_000;
}

// ─── The ideas panel registers here while it is mounted ─────────────────────

export interface AutoIdeasOutcome {
	/** Template groups made this run, ready to generate. */
	groupIds: string[];
	ideas: number;
	noDocs?: boolean;
}

type IdeasRunner = (pipelineId: string) => Promise<AutoIdeasOutcome>;
const ideasRunners = new Map<string, IdeasRunner>();

export function registerAutoIdeasRunner(pipelineId: string, fn: IdeasRunner): () => void {
	ideasRunners.set(pipelineId, fn);
	return () => {
		if (ideasRunners.get(pipelineId) === fn) ideasRunners.delete(pipelineId);
	};
}

async function waitFor<T>(get: () => T | undefined, ms: number): Promise<T | undefined> {
	const deadline = Date.now() + ms;
	for (;;) {
		const v = get();
		if (v !== undefined || Date.now() >= deadline) return v;
		await new Promise((r) => setTimeout(r, 100));
	}
}

// ─── The run ────────────────────────────────────────────────────────────────

let running: string | null = null;
const RUNNING_EVENT = "ae-artifact-auto-running";

export function autoRunningPipeline(): string | null {
	return running;
}

function setRunning(pipelineId: string | null): void {
	running = pipelineId;
	try {
		window.dispatchEvent(new CustomEvent(RUNNING_EVENT));
		window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
	} catch {
		/* no window */
	}
}

/** One run for one pipeline. Exported for the tests and a future "Run now". */
export async function runAutoOnce(pipelineId: string): Promise<AutoRunResult> {
	const { openPipelineGenerateTab, getMcpRelayHandler } = await import("./mcp-relay-client");
	if (!(await openPipelineGenerateTab(pipelineId))) {
		throw new Error("This pipeline could not be opened in the editor.");
	}
	const runIdeas = await waitFor(() => ideasRunners.get(pipelineId), 8_000);
	if (!runIdeas) throw new Error("The pipeline's Generate tab did not open.");
	const made = await runIdeas(pipelineId);
	if (made.noDocs) return { kind: "noDocs" };
	if (made.groupIds.length === 0) return { kind: "noIdeas" };
	const generate = getMcpRelayHandler("generate_run");
	if (!generate) throw new Error("The pipeline's Generate section is not open.");
	const out = (await generate({ pipelineId, groupIds: made.groupIds }, () => {})) as { count?: number } | undefined;
	return { kind: "videos", ideas: made.ideas, videos: Number(out?.count) || 0 };
}

async function runDue(pipelineIds: () => string[]): Promise<void> {
	if (running) return;
	const now = Date.now();
	const known = new Set(pipelineIds());
	const due = Object.keys(readAll()).filter((id) => {
		if (!known.has(id)) return false;
		const at = nextAutoRunAt(loadAutoSchedule(id), now);
		return at !== null && at <= now;
	});
	for (const id of due) {
		// Marked before the run, so a failure waits a full interval instead of retrying every minute.
		saveAutoSchedule(id, { lastRunAt: Date.now() });
		setRunning(id);
		let result: AutoRunResult;
		try {
			result = await runAutoOnce(id);
		} catch (err) {
			result = { kind: "failed", error: err instanceof Error ? err.message : String(err) };
			console.warn("[artifact-auto] run failed:", err);
		} finally {
			setRunning(null);
		}
		saveAutoSchedule(id, { lastResult: result });
	}
}

/**
 * Start the tab's clock. `pipelineIds` lists the pipelines this editor can
 * open now (a schedule for a deleted pipeline is skipped). With two artifact
 * tabs open, a Web Lock lets only one run at a time.
 */
export function startArtifactAutoScheduler(pipelineIds: () => string[]): () => void {
	let stopped = false;
	const tick = () => {
		if (stopped || running) return;
		const locks = (navigator as Navigator & { locks?: LockManager }).locks;
		if (locks?.request) {
			void locks
				.request("ae-artifact-auto-schedule", { ifAvailable: true }, async (lock) => {
					if (lock && !stopped) await runDue(pipelineIds);
				})
				.catch(() => {});
		} else {
			void runDue(pipelineIds);
		}
	};
	const first = window.setTimeout(tick, 5_000);
	const timer = window.setInterval(tick, TICK_MS);
	return () => {
		stopped = true;
		window.clearTimeout(first);
		window.clearInterval(timer);
	};
}
