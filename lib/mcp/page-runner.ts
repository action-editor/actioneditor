/**
 * Is one of this user's open pages able to take this job?
 *
 * The relay used to ask only "does any presence row exist", and every row
 * counted: a hidden editor realm, a box's per-session page, a phone, a tab whose
 * row had not expired yet. None of those claims an unpinned editor or render
 * job, so a call made with no app tab open was queued for "the connected
 * browser", sat unclaimed for two minutes, failed as "Browser stopped
 * responding" and only then moved to a cloud editor.
 *
 * For editor and render work this asks the question the job scheduler already
 * asks (lib/fleet/lane-liveness.ts): a box's primary page takes editor and
 * render work (not a pipeline's render or the start of an edit: machineOpensAnotherPage),
 * a tab takes what its capabilities allow. Every other lane keeps
 * the any-row rule: those tools have their own offers and fallbacks that place
 * them (vision, index, language), and the tab's part in them is not a plain
 * claim.
 *
 * In every lane, three kinds of row are not a page that takes unpinned work: a
 * realm (a hidden editor iframe or a box's per-session page holds one session
 * and refuses everything else: isRunnableHere), a row that said goodbye
 * (`disconnected_at`), and the browser-wide `pdev_` row a tab posts beside its
 * own `dev_` row (it mirrors whichever tab posted last, so it cannot speak for
 * one tab's editor, session or breaker).
 *
 * Pure: the relay (lib/mcp/relay.ts) and the box scheduler
 * (app/api/worker/pending/route.ts) both read it.
 */

import { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";
import { sharesWorkWith } from "@/lib/fleet/machine-owner";
import { PRESENCE_WINDOW_MS } from "@/lib/fleet/types";
import { workflowJobAllowed } from "@/lib/fleet/workflow-stamp";
import {
	busyTabHoldsJob,
	type DeviceCapabilities,
	parseCapabilities,
	toolDemand,
} from "@/lib/mcp/device-capability-routing";
import { degradedClasses, isBreakerClass, parseBreakerState } from "@/lib/mcp/device-circuit-breaker";
import { startsEditorSession, WORKER_USER_AGENT } from "@/lib/mcp/editor-session";
import { TEMPLATE_LOADING_RENDER_TOOLS } from "@/lib/mcp/visible-editor";
import {
	laneForTool,
	liveRunnerKinds,
	type PresenceRow,
	toolHasLiveRunner,
} from "@/lib/fleet/lane-liveness";

/** Columns the rule reads from device_sessions. */
export const PAGE_RUNNER_COLUMNS =
	"user_id, device_id, user_agent, last_seen_at, disconnected_at, capabilities, topic, recent_failures";

/** A presence row plus the server's own breaker record for that device. */
export type PageRow = PresenceRow & { recent_failures?: unknown };

/** A live editor session and the page holding it (editor_sessions, status live). */
export interface HeldSession {
	deviceId: string | null;
	templateId: string | null;
}

/**
 * What an unclaimed job waits on, read from the user's pages.
 *
 * - `page`: a page that takes it is open; the job waits for it to claim.
 * - `busy`: the only page that could take it is set to Busy, and refuses renders until Available.
 * - `editor-open`: the only tabs have the editor on screen, and a saved-template render would load over it.
 * - `session-held`: the only tabs hold an editor session the render would replace: of another template (the relay saves and parks one first when it can: parkCandidates), never saved, or with edits that could not be saved first (lib/mcp/save-first.ts).
 * - `breaker`: the only tabs failed this kind of work twice lately (device-circuit-breaker.ts).
 * - `phone`: the only tabs are phones, which cannot run it.
 * - `no-tab`: no page that takes unpinned work (none, only hidden or box session pages, or closed).
 */
export type PageWait = "page" | "busy" | "editor-open" | "session-held" | "breaker" | "phone" | "no-tab";

/** The more useful reason to report when several rows each fail for their own. */
const REASON_ORDER: readonly PageWait[] = ["page", "busy", "editor-open", "session-held", "breaker", "phone", "no-tab"];

function better(a: PageWait, b: PageWait): PageWait {
	return REASON_ORDER.indexOf(b) < REASON_ORDER.indexOf(a) ? b : a;
}

function isWorkerRow(row: PageRow, caps: DeviceCapabilities | null): boolean {
	return row.user_agent === WORKER_USER_AGENT || caps?.headless === true;
}

/**
 * A pipeline's own renders run only in a page with that pipeline's Generate open
 * (mcp-relay-client.ts GENERATE_TAB_TOOLS). A tab opens it for the job, and so does a machine's main
 * page when it next looks for work (opensPipelineHere). One that does not, on older code or with that
 * pipeline failing to open, is loaded again for it by the machine once the job is handed over
 * (workers/ai-image-video/src/controller.mjs), so that page is no reason to leave the job to "the
 * open tab" or to hold it back: on 2026-12-25 a run sat two minutes that way beside an idle Space.
 */
const PIPELINE_PAGE_TOOLS: ReadonlySet<string> = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
]);

export function needsPipelinePage(tool: string | null | undefined): boolean {
	return typeof tool === "string" && PIPELINE_PAGE_TOOLS.has(tool);
}

/**
 * Work a machine does without its main page being counted on for it: a pipeline's render, which that
 * page may have to be loaded for, and the start of an edit, which it turns down. A machine opens a
 * page of its own for each edit, where the project is saved when it is put away
 * (packages/actioneditor-editor/services/editor-session-realm.ts canRunSessionJobHere).
 * The main page once took a start for the pipeline it had open and left the rest, so a new edit for
 * another pipeline sat unclaimed (2026-12-26).
 */
function machineOpensAnotherPage(tool: string | null | undefined): boolean {
	return needsPipelinePage(tool) || (typeof tool === "string" && startsEditorSession(tool));
}

/**
 * How long such a render is still held back for a page the person already has up on a machine: an
 * idle page looks for jobs every 10 seconds, and opens the pipeline for one.
 */
export const PIPELINE_PAGE_HEAD_START_MS = 15_000;

/**
 * Whether a job this old is still left to the page the person has up on a machine, before the
 * machine opens another for it. `stalledMs`: how long a page has for work it can do as it stands.
 */
export function leftToWorkerPage(tool: string | null | undefined, ageMs: number, stalledMs: number): boolean {
	return !(ageMs > (needsPipelinePage(tool) ? PIPELINE_PAGE_HEAD_START_MS : stalledMs));
}

/**
 * The rows of pages that could take the work the machine `instanceId` is offered, and so may be
 * waited for before it is handed over. For a HighLevel workflow machine they are the pages on that
 * machine or on another of its pool; for any other machine, all but those on workflow machines.
 */
export function pagesSharingWorkWith<T extends { capabilities?: unknown }>(instanceId: string | null, rows: readonly T[]): T[] {
	return rows.filter((row) => sharesWorkWith(instanceId, parseCapabilities(row.capabilities)?.instanceId));
}

function isBrowserWideRow(row: PageRow): boolean {
	return typeof row.device_id === "string" && row.device_id.startsWith("pdev_");
}

/**
 * This user's rows that could take unpinned work, as defined above. A page on a HighLevel workflow
 * machine takes only a job stamped for that machine, and no other page takes such a job
 * (workflowJobAllowed, as when the page asks for work in app/api/mcp/jobs/route.ts). `args`: the
 * job's; without them, the pages for work that carries no stamp.
 */
export function livePageRows(rows: readonly PageRow[], userId: string, now: number, args?: PageQuery["args"]): PageRow[] {
	const own = rows.filter((row) => {
		if (row.user_id !== userId) return false;
		if (row.disconnected_at) return false;
		if (row.topic === EDITOR_REALM_PRESENCE_TOPIC) return false;
		if (!workflowJobAllowed({ instanceId: parseCapabilities(row.capabilities)?.instanceId ?? "" }, args, userId, now)) return false;
		const seen = Date.parse(String(row.last_seen_at ?? ""));
		return Number.isFinite(seen) && now - seen <= PRESENCE_WINDOW_MS;
	});
	const tabRow = own.some((row) => !isBrowserWideRow(row) && !isWorkerRow(row, parseCapabilities(row.capabilities)));
	return tabRow ? own.filter((row) => !isBrowserWideRow(row)) : own;
}

export interface PageQuery {
	tool: string | null | undefined;
	args: Record<string, unknown> | null | undefined;
	/** The user's presence rows seen inside the presence window. */
	rows: readonly PageRow[];
	userId: string;
	now: number;
	/** Live editor sessions and the device holding each; read for template renders. */
	held?: readonly HeldSession[];
}

/**
 * The row holds a live editor session that a render loading `templateId`
 * would replace: one of another template or never saved, or one of this
 * template that its page does not say is saved as it stands (`sessionSaved`,
 * from autosave's hash; a page from before it says nothing). The render saved
 * that session first (lib/mcp/save-first.ts), so this is one whose save did
 * not land. The page checks the same when it claims (lib/mcp/visible-editor.ts).
 */
function sessionInTheWay(
	row: PageRow,
	caps: DeviceCapabilities | null,
	held: readonly HeldSession[],
	templateId: unknown,
): boolean {
	const own = held.filter((s) => !!s.deviceId && s.deviceId === row.device_id);
	if (own.length === 0) return false;
	return caps?.sessionSaved !== true || own.some((s) => !s.templateId || s.templateId !== templateId);
}

/** Whether the page rule below decides for this tool: editor and render work. Other lanes keep the any-row rule. */
export function pageRuleApplies(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	const lane = laneForTool(typeof tool === "string" ? tool : "", args);
	return lane === "editor" || lane === "render";
}

export function pageWait(input: PageQuery): PageWait {
	const rows = livePageRows(input.rows, input.userId, input.now, input.args);
	if (rows.length === 0) return "no-tab";
	const tool = typeof input.tool === "string" ? input.tool : "";
	if (!pageRuleApplies(tool, input.args)) return "page";
	// A session pin makes every page of the owner count, because the realm
	// holding the session takes its jobs. Whether a page can START or host
	// unpinned work is the question here, so the pin is left out.
	const args = { ...(input.args ?? {}) };
	delete args.__sessionId;
	delete args.__wakeTemplateId;
	const loadsTemplate = TEMPLATE_LOADING_RENDER_TOOLS.has(tool);
	const demand = toolDemand(tool);
	let reason: PageWait = "no-tab";
	for (const row of rows) {
		const caps = parseCapabilities(row.capabilities);
		if (isWorkerRow(row, caps) && machineOpensAnotherPage(tool)) continue;
		if (!isWorkerRow(row, caps)) {
			// The tab refuses a render that would load a template over the project
			// on screen, or over a session it holds that would lose work to it
			// (lib/mcp/visible-editor.ts).
			if (loadsTemplate && caps?.editorOpen === true) {
				reason = better(reason, "editor-open");
				continue;
			}
			if (loadsTemplate && sessionInTheWay(row, caps, input.held ?? [], args.templateId)) {
				reason = better(reason, "session-held");
				continue;
			}
			if (
				isBreakerClass(demand) &&
				degradedClasses(parseBreakerState(row.recent_failures, input.now), input.now).includes(demand)
			) {
				reason = better(reason, "breaker");
				continue;
			}
		}
		if (!toolHasLiveRunner(tool, args, liveRunnerKinds([], [row], input.now), { userId: input.userId })) {
			if (caps?.isMobile === true) reason = better(reason, "phone");
			continue;
		}
		// Busy refuses renders until the person switches back. Other work it
		// holds, with a progress line saying so, and runs once Available.
		if (!isWorkerRow(row, caps) && caps?.busy === true && !busyTabHoldsJob(tool)) {
			reason = better(reason, "busy");
			continue;
		}
		return "page";
	}
	return reason;
}

/**
 * Whether the relay should queue this job for the user's own page. A Busy page
 * counts: Busy is the person's switch, and the job runs when they flip it back
 * (on a plan with cloud processing the box scheduler takes a render sooner:
 * coveredByUserPage).
 */
export function pageCouldTake(input: PageQuery): boolean {
	const wait = pageWait(input);
	return wait === "page" || wait === "busy";
}

/**
 * The machine whose page the job waits for, when no tab of theirs would take it: the `instanceId`
 * that page reports ("" when it reports none). Null when a tab takes it, or no page does.
 */
export function machinePageTaking(input: PageQuery): string | null {
	if (pageWait(input) !== "page") return null;
	const machines = input.rows.filter((row) => isWorkerRow(row, parseCapabilities(row.capabilities)));
	const tabs = input.rows.filter((row) => !machines.includes(row));
	if (pageWait({ ...input, rows: tabs }) === "page") return null;
	const taker = machines.find((row) => pageWait({ ...input, rows: [row] }) === "page");
	return taker ? (parseCapabilities(taker.capabilities)?.instanceId ?? "") : null;
}

/** A tab that would take a saved-template render once the session it holds is parked. */
export interface ParkCandidate {
	deviceId: string;
	/** The template of the session it holds (not the one to render). */
	templateId: string;
	/** Its page says that session is saved as it stands: it parks without a save. */
	saved: boolean;
}

/**
 * The tabs whose one objection to a saved-template render is the live editor
 * session they hold of ANOTHER template: saving and parking it (lib/mcp/save-first.ts)
 * frees the tab. Not the editor on screen (what a person has open is never
 * parked), not a Busy tab, not a box page, and not a session never saved as a
 * template (it has no row to save onto and wake from). Those saved as they
 * stand come first.
 */
export function parkCandidates(input: PageQuery): ParkCandidate[] {
	const tool = typeof input.tool === "string" ? input.tool : "";
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(tool)) return [];
	const templateId = input.args?.templateId;
	const held = input.held ?? [];
	const out: ParkCandidate[] = [];
	for (const row of livePageRows(input.rows, input.userId, input.now, input.args)) {
		const caps = parseCapabilities(row.capabilities);
		if (isWorkerRow(row, caps) || caps?.editorOpen === true || caps?.busy === true) continue;
		const own = held.filter((s) => !!s.deviceId && s.deviceId === row.device_id);
		const session = own.length === 1 ? own[0] : null;
		if (!session?.templateId || session.templateId === templateId) continue;
		if (pageWait({ ...input, rows: [row], held: held.filter((s) => s !== session) }) !== "page") continue;
		out.push({ deviceId: String(row.device_id), templateId: session.templateId, saved: caps?.sessionSaved === true });
	}
	return out.sort((a, b) => Number(b.saved) - Number(a.saved));
}

/**
 * The box scheduler's "a page of this user's will claim it" (isCovered in
 * app/api/worker/pending/route.ts), which holds the job back from the fleet
 * until it is STALLED_MS old. The same rule as the relay's, so a job is not
 * held for a page that refuses it: a worker-only job is covered only by the
 * user's own box page that may take it (not a realm, and on the pinned box),
 * anything else only by a page that would claim it now.
 */
export function coveredByUserPage(input: PageQuery): boolean {
	const args = input.args ?? {};
	if (args.__workerOnly === true) {
		if (machineOpensAnotherPage(input.tool)) return false;
		const pin = typeof args.__instanceId === "string" ? args.__instanceId.trim() : "";
		return livePageRows(input.rows, input.userId, input.now, input.args).some((row) => {
			const caps = parseCapabilities(row.capabilities);
			if (!isWorkerRow(row, caps)) return false;
			return !pin || !caps?.instanceId || caps.instanceId === pin;
		});
	}
	return pageWait(input) === "page";
}

/** Live editor_sessions rows (user_id, device_id, template_id) grouped by user, for coveredByUserPage's `held`. */
export function heldSessionsByUser(
	rows: ReadonlyArray<{ user_id?: unknown; device_id?: unknown; template_id?: unknown }>,
): Map<string, HeldSession[]> {
	const out = new Map<string, HeldSession[]>();
	for (const row of rows) {
		if (typeof row.user_id !== "string" || !row.user_id) continue;
		const list = out.get(row.user_id) ?? [];
		list.push({
			deviceId: typeof row.device_id === "string" ? row.device_id : null,
			templateId: typeof row.template_id === "string" ? row.template_id : null,
		});
		out.set(row.user_id, list);
	}
	return out;
}

/**
 * The box scheduler's isCovered for many users at once: coveredByUserPage with
 * each user's held sessions, the list the relay reads too (heldSessionsFor in
 * lib/mcp/relay.ts). Without it a render waited STALLED_MS for a tab that
 * refuses it because it holds another template's session.
 */
export function pendingCoverage(input: {
	rows: readonly PageRow[];
	held: ReadonlyMap<string, readonly HeldSession[]>;
	now: number;
}): (userId: string, tool: string, args: Record<string, unknown>) => boolean {
	return (userId, tool, args) =>
		coveredByUserPage({ tool, args, rows: input.rows, userId, now: input.now, held: input.held.get(userId) ?? [] });
}

/** The reason, said to the person: "your only open Action Editor tab …". */
export function pageWaitSentence(wait: PageWait): string {
	switch (wait) {
		case "busy":
			return "your Action Editor tab is set to Busy, so it takes no renders";
		case "editor-open":
			return "your only open Action Editor tab has the editor on screen, and rendering a saved template there would replace the project you are editing";
		case "session-held":
			return "your only open Action Editor tab holds an editor session that could not be saved and set aside first (one of another template that was not parked, one never saved, or one of this template whose save did not land), and rendering a saved template there would replace that session's project";
		case "breaker":
			return "your Action Editor tab failed this kind of work twice within ten minutes, so it is not given more of it for half an hour";
		case "phone":
			return "your only open Action Editor tab is on a phone, which cannot run this";
		case "page":
			return "your open Action Editor tab can run it";
		default:
			return "no open Action Editor tab of yours can take it";
	}
}

/** What to do about it, before calling again. */
export function pageWaitRemedy(wait: PageWait): string {
	switch (wait) {
		case "busy":
			return "Switch the tab to Available and call again";
		case "editor-open":
			return "Open Action Editor in a second tab (the dashboard is enough) and call again; to render what an open session holds, unsaved edits included, use editor_render_preview (a still) or editor_export_video in that session";
		case "session-held":
			return "Open Action Editor in a second tab (the dashboard is enough) and call again; to render what the session holds, unsaved edits included, use editor_render_preview (a still) or editor_export_video in that session";
		case "breaker":
			// The record is the tab's own (sessionStorage, and its dev_ row): a
			// reload keeps it, a new tab starts clean.
			return "Open Action Editor in a new tab and call again (a reloaded tab keeps its record), or try again in half an hour";
		case "phone":
			return "Open Action Editor in a desktop browser and call again";
		default:
			return "Open Action Editor in a browser tab (signed in) and call again";
	}
}

/** What starts a job that is already queued and waiting, for a poll handle (no new call needed). */
function pageWaitStarter(wait: PageWait): string {
	switch (wait) {
		case "editor-open":
			return "Opening Action Editor in a second tab (the dashboard is enough) starts it there";
		case "session-held":
			return "Opening Action Editor in a second tab (the dashboard is enough) starts it there";
		case "breaker":
			return "Opening Action Editor in a new tab starts it there";
		case "phone":
			return "Opening Action Editor in a desktop browser starts it there";
		default:
			return "Opening Action Editor in a browser tab (signed in) starts it there";
	}
}

/**
 * The refusal when no page of theirs can take the job and no cloud editor may
 * run it instead. `why`: the plan has no cloud processing (`plan`, worded with
 * the `upgrade_required:` prefix the gate uses: lib/fleet/entitlement-gate.ts),
 * no cloud editor is on or online (`none`), or the caller ruled one out
 * (`opted-out`, preferContainer: false).
 */
export function noPageRefusal(wait: PageWait, why: "plan" | "none" | "opted-out"): string {
	const sentence = pageWaitSentence(wait);
	const said = `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
	const remedy = `${pageWaitRemedy(wait)}.`;
	if (why === "plan") {
		return `upgrade_required:cloud_compute: ${said} A cloud editor could run it without your tab, but cloud processing needs a paid plan. ${remedy}`;
	}
	if (why === "opted-out") {
		return `${said} The call asked not to use a cloud editor (preferContainer: false). ${remedy}`;
	}
	return `${said} No cloud editor is online to run it instead. ${remedy}, or try again in a few minutes.`;
}

/**
 * A browser job that failed in the tab or was never taken, on a plan without
 * cloud processing. Its retry on a cloud editor used to be queued and then
 * refused by the box gate a poll later, as a job that "can't run in your
 * browser tab"; the caller hears the first failure and the reason now.
 */
export function cloudRetryRefusal(error: string, wait: PageWait): string {
	const first = error.trim().replace(/[.\s]*$/, ".");
	if (wait === "page") {
		return `upgrade_required:cloud_compute: ${first} Running it again on a cloud editor needs a paid plan (cloud processing). Call again to run it in your tab; reload the tab if it keeps failing.`;
	}
	const sentence = pageWaitSentence(wait);
	return `upgrade_required:cloud_compute: ${first} Running it on a cloud editor instead needs a paid plan (cloud processing), and ${sentence}. ${pageWaitRemedy(wait)}.`;
}

/**
 * Why a job nobody has claimed is still waiting, for the caller's poll handle. `ownMachine`: it is
 * held for the person's own cloud machine (lib/fleet/own-cloud.ts), so no tab and no cloud editor of
 * ours comes for it. `looksAtPictures`: the picture model answers it, slowly without a graphics card.
 * `writesItself`: its own language model does, as no key answers (lib/fleet/own-machine-language.ts).
 * `started`: it is running there already.
 * `besideOthers`: that machine only sends it on to their Hugging Face studio, beside its other jobs
 * (lib/fleet/own-machine-studio.ts studioJobRunsBeside).
 * `machinePage`: the page that takes it is a machine's (machinePageTaking), so there is no tab to
 * bring to the front.
 * `anyLooker`: it looks at pictures, and nothing was on to be given it on a site that starts no
 * cloud worker (relay.ts waitsForAnyLooker).
 */
export function unclaimedNote(input: {
	hasPage: boolean;
	workerOnly: boolean;
	wait?: PageWait;
	ownMachine?: boolean;
	started?: boolean;
	looksAtPictures?: boolean;
	writesItself?: boolean;
	besideOthers?: boolean;
	/** No tab of theirs takes it: the page already up on their own machine, or on a cloud editor, does. */
	machinePage?: "own" | "cloud" | null;
	anyLooker?: boolean;
}): string {
	const poll = "Poll mcp_job_status with this jobId; do not call the tool again.";
	if (input.anyLooker) {
		return `Not started yet: queued until a tab of yours or a machine that can look at pictures takes it. With neither on, opening Action Editor in a desktop browser starts it there within about two minutes. ${poll}`;
	}
	if (input.ownMachine && input.besideOthers) {
		if (input.started) return `Your own cloud machine sent this to your Hugging Face studio and waits for it there. ${poll}`;
		return `Not started yet: waiting for your own cloud machine (one that sleeps takes a minute or two to start). It sends this to your Hugging Face studio beside its other jobs, one request at a time. ${poll}`;
	}
	if (input.ownMachine) {
		const slow = input.looksAtPictures
			? " With no graphics card it needs about a minute for each picture it looks at."
			: input.writesItself
				? " No AI key of yours answers this, so its own language model does, which takes many minutes with no graphics card; with a key (Settings → Keys) it takes a minute or two."
				: "";
		if (input.started) return `Running on your own cloud machine.${slow} ${poll}`;
		return `Not started yet: waiting for your own cloud machine (one that sleeps takes a minute or two to start, and it does most jobs one after another).${slow} ${poll}`;
	}
	if (input.workerOnly) {
		return `Not started yet: waiting for a cloud editor to pick it up (one that is starting takes a minute or two). ${poll}`;
	}
	if (input.wait === "busy") {
		return `Not started yet: ${pageWaitSentence("busy")}. Switching it to Available starts it there; with cloud processing a cloud editor takes it within a minute or two. ${poll}`;
	}
	if (input.hasPage && input.machinePage) {
		const where = input.machinePage === "own" ? "your own cloud machine" : "a cloud editor";
		return `Not started yet: waiting for ${where}, which is already running and does most jobs one after another. ${poll}`;
	}
	if (input.hasPage) {
		return `Not started yet: waiting for the open Action Editor tab to pick it up (a background tab can be slow to respond; bringing it to the front starts it). ${poll}`;
	}
	const wait: PageWait = input.wait && input.wait !== "page" ? input.wait : "no-tab";
	return `Not started yet: ${pageWaitSentence(wait)}, so it moves to a cloud editor if no tab takes it within about two minutes (on a plan with cloud processing). ${pageWaitStarter(wait)}; pass preferContainer: true next time to start on a cloud editor. ${poll}`;
}

/** The error for a job no browser claimed, as opposed to one a browser dropped. */
export const NEVER_CLAIMED_ERROR =
	"No browser took this job in 2 minutes (no open Action Editor tab picked it up).";

/** The same for a job only a cloud editor may take (`__workerOnly`). */
export const NEVER_CLAIMED_BY_CLOUD_ERROR =
	"No cloud editor took this job in 2 minutes (none was free, or the one starting is not up yet). Call the tool again in a few minutes.";
