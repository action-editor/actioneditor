/**
 * A render of a template saves that template's editor session first, so the
 * render, in a tab or on a cloud editor, is the template as its session holds
 * it (the owner's rule, 2026-11-19: a save is undoable through the edit
 * history it writes).
 *
 * The relay (lib/mcp/relay.ts saveTemplateSessionFirst) finds the pages
 * holding a session of the template: a page's presence names the template its
 * session is on (`heldTemplateId`; the editor on screen holds the one it
 * shows), and a page from before that says nothing counts when the live
 * session row names its device. It queues SAVE_FOR_RENDER_TOOL pinned to each
 * (lib/mcp/save-first-relay.ts), and the page saves the normal way, with the
 * version it loaded, its edit history and its local media
 * (packages/actioneditor-editor/services/save-for-render.ts). Only then is the render
 * queued, placed as any render of the saved template is
 * (lib/mcp/visible-editor.ts): the page that saved now holds the saved copy,
 * so it may take the render itself.
 *
 * Bounded: a page that does not pick the save up within SAVE_FIRST_CLAIM_MS,
 * or has not finished it within SAVE_FIRST_DONE_MS, does not hold the render
 * up; the render is of the copy saved before and says so. A page whose last
 * presence says it is probably gone, or that it had nothing unsaved in the
 * background, is given SAVE_FIRST_QUIET_CLAIM_MS, and is not waited for at all
 * once another page holding the template has answered with it saved
 * (holderUnhurried). A save refused because the template was saved elsewhere
 * since stops the render: nothing is overwritten, and the caller settles it
 * first.
 *
 * Pure: who holds the template, what a page answers, what each read of the
 * save job decides, and what the render's result says (from a stamp the relay
 * puts on the render's args, so a quick result, a cloud editor's and
 * mcp_job_status all read the same).
 */

import { type DeviceCapabilities, parseCapabilities } from "./device-capability-routing";

/** The job the relay queues for a page holding the session. Relay-only: not in tools/list. */
export const SAVE_FOR_RENDER_TOOL = "editor_save_for_render";

/** How long the page holding the session has to pick the save up. */
export const SAVE_FIRST_CLAIM_MS = 15_000;

/** How long a render waits for that save in all. */
export const SAVE_FIRST_DONE_MS = 30_000;

/** How often the relay reads the save job while it waits. */
export const SAVE_FIRST_POLL_MS = 500;

/**
 * Presence counted for a holder. Wider than the relay's 90 s: a background
 * tab's heartbeat can be throttled past a minute. A page in it that has been
 * silent longer than its heartbeat allows is still asked, but costs only
 * SAVE_FIRST_QUIET_CLAIM_MS (holderSilent).
 */
export const SAVE_FIRST_PRESENCE_MS = 180_000;

/**
 * A page that was on screen when it last posted presence and has been silent
 * longer than this is probably gone: frozen, closed, crashed or asleep without
 * its pagehide beacon. A visible page's timers are not throttled, so it posts
 * every 60 s (use-page-presence.ts HEARTBEAT_MS, the realm's too); 30 s
 * more covers a late post (a busy main thread, a slow network). The relay's
 * own presence window, 90 s, is the same sum.
 */
export const SAVE_FIRST_VISIBLE_SILENCE_MS = 90_000;

/**
 * The same for a page that was in the background when it last posted, or did
 * not say (a bundle from before `visible`). Chrome holds a tab hidden for five
 * minutes to one timer wake-up a minute, so its 60 s heartbeat can land up to
 * two minutes apart; 30 s more for a late one. Inside this such a page is
 * asked and waited for like any other: it is alive, its poll for work keeps
 * its pace in the background (its ticks come from a worker:
 * lib/util/background-timer.ts), and it
 * may hold the very work a render must not miss (an agent's session, an editor
 * left mid-edit). A frozen tab looks the same from here until its silence
 * outlasts this.
 */
export const SAVE_FIRST_HIDDEN_SILENCE_MS = 150_000;

/**
 * How long a page that is probably gone (holderSilent), or was in the
 * background with nothing unsaved when it last posted, has to pick its save
 * up: long enough for a page that is already asking often to take it, no
 * longer, since a render misses nothing of such a page that waiting would
 * get. Neither is waited for at all once another page holding the template
 * has answered with it saved.
 */
export const SAVE_FIRST_QUIET_CLAIM_MS = 3_000;

/** Pages saved for one render: one template is rarely open in more than two. */
export const MAX_SAVE_FIRST_HOLDERS = 3;

/** Written on a save job the render stopped waiting for before any page took it. */
export const SAVE_FIRST_SUPERSEDED =
	"Not run: the render this save was for went ahead without it (no page picked the save up in time).";

/** Why a page did not save, as the page answers it (`code`) and the caller reads it. */
export const SAVE_SKIP_REASONS = {
	"not-held": "that page no longer holds this template's session",
	generating:
		"a Generate run is rendering in that page and has its project store until it ends, so it was not saved mid-run",
	"read-only": "the template open there is not one this account can save onto (a built-in, or one shared with it)",
	"row-preview": "a Merge Data row is previewed there, and a save would write that row over the pipeline template",
	// A park (parkForRenderArgs) only:
	"on-screen": "the editor is on screen there, and what a person has open is never parked",
	"other-job": "another job is running in that page, and parking its session would take the project from under it",
} as const;

export type SaveSkipCode = keyof typeof SAVE_SKIP_REASONS;

/** The holder's page is set to Busy: it runs no agent work, a save included. */
export const SAVE_FIRST_BUSY =
	"the page holding it is set to Busy, which runs no agent work, a save included (switching it to Available lets the next render save it)";

/** The page's answer: the save job's result. */
export interface SaveForRenderAnswer {
	ok: true;
	outcome: "saved" | "unchanged" | "conflict" | "skipped" | "failed";
	templateId: string;
	/** The session the page holds, when it holds one. */
	sessionId: string | null;
	/** The editor on screen answered (its person sees the save, or the conflict banner). */
	onScreen: boolean;
	/** saved: the row's version after the save. */
	savedVersion?: string | null;
	/** skipped: which of SAVE_SKIP_REASONS. */
	code?: SaveSkipCode;
	/** conflict, skipped, failed: why, in words the caller reads. */
	reason?: string;
	/** A park: the session was parked after its save (or with nothing to save). */
	parked?: boolean;
	/** A park that saved but did not park: why. */
	parkReason?: string;
}

/** What one page's save came to, or all of them together (combineSaveFirst). */
export type SaveFirstOutcome =
	| { kind: "saved"; sessionId: string | null; onScreen: boolean; savedVersion: string | null }
	| { kind: "unchanged"; sessionId: string | null; onScreen: boolean }
	| { kind: "conflict"; sessionId: string | null; onScreen: boolean; reason: string }
	/** The page did not hold it after all: as if no page did. */
	| { kind: "not-held"; sessionId: string | null; onScreen: boolean }
	/**
	 * `remedy`: work is known or likely to be missing, and a later render can
	 * save it (not so for a template this account cannot save onto).
	 * `unanswered`: the page did not pick its save up.
	 */
	| {
			kind: "not-saved";
			sessionId: string | null;
			onScreen: boolean;
			reason: string;
			remedy: boolean;
			unanswered?: Unanswered;
	  };

/** A page that did not pick its save up, as its last presence had it. */
export interface Unanswered {
	/** Its session held unsaved work then; null when the page did not say. */
	unsaved: boolean | null;
	/** It was on screen then; null when the page did not say. */
	visible: boolean | null;
	/** How long before the ask it last posted; null when not known. */
	seenAgoMs: number | null;
	/** Silent longer than its heartbeat allows: probably closed or asleep (holderSilent). */
	silent: boolean;
}

/** A page the relay asks to save, from presence and the session registry. */
export interface SessionHolder {
	/** The page's claim id (`dev_…`): the save job is pinned to it. */
	deviceId: string;
	/** The session row the registry pairs with that page, pinned too when known. */
	sessionId: string | null;
	busy: boolean;
	onScreen: boolean;
	/** Its last presence said its session held unsaved work. Absent when it did not say. */
	unsaved?: boolean;
	/** Its last presence was posted on screen. Absent when it did not say. */
	visible?: boolean;
	/** How long before the ask it last posted presence. Absent when not known. */
	seenAgoMs?: number;
}

/**
 * What a page's last presence says, for how long to wait on it: whether its
 * session held unsaved work (`unsaved`; a bundle from before it said as much
 * off screen with `sessionSaved`), whether it was on screen, and how long ago
 * it posted. Each is left out when the page did not say.
 */
function lastPresence(
	caps: DeviceCapabilities | null,
	lastSeenAt: unknown,
	now: number | undefined,
): Pick<SessionHolder, "unsaved" | "visible" | "seenAgoMs"> {
	const out: Pick<SessionHolder, "unsaved" | "visible" | "seenAgoMs"> = {};
	const fromSaved = caps?.editorOpen !== true && typeof caps?.sessionSaved === "boolean" ? !caps.sessionSaved : undefined;
	const unsaved = caps?.unsaved ?? fromSaved;
	if (unsaved !== undefined) out.unsaved = unsaved;
	if (caps?.visible !== undefined) out.visible = caps.visible;
	const at = typeof lastSeenAt === "string" ? Date.parse(lastSeenAt) : Number.NaN;
	if (now !== undefined && Number.isFinite(at)) out.seenAgoMs = Math.max(0, now - at);
	return out;
}

/**
 * Silent longer than its heartbeat allows: probably gone (frozen, closed,
 * crashed or asleep) without its pagehide beacon. SAVE_FIRST_VISIBLE_SILENCE_MS
 * for a page last seen on screen, SAVE_FIRST_HIDDEN_SILENCE_MS otherwise.
 */
export function holderSilent(holder: Pick<SessionHolder, "visible" | "seenAgoMs">): boolean {
	if (holder.seenAgoMs === undefined) return false;
	return holder.seenAgoMs > (holder.visible === true ? SAVE_FIRST_VISIBLE_SILENCE_MS : SAVE_FIRST_HIDDEN_SILENCE_MS);
}

/**
 * A page not worth the whole claim bound: probably gone, or in the background
 * with nothing unsaved when it last posted. A page on screen always gets it:
 * it answers within a second when it is there, and its presence can trail an
 * edit by a few seconds (its page-state check), so its own answer is the word
 * and a conflict it would raise is not missed.
 */
export function holderUnhurried(holder: Pick<SessionHolder, "unsaved" | "visible" | "seenAgoMs">): boolean {
	return holderSilent(holder) || (holder.unsaved === false && holder.visible !== true);
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The pages holding a session of `templateId`. `presence`: the user's fresh,
 * connected device_sessions rows; `sessions`: the template's editor_sessions
 * rows that are not closed. A page that names the template it holds is the
 * word; one that names nothing (a bundle from before `heldTemplateId`, or a
 * page holding nothing) counts only when a live row names its device. The
 * persistent `pdev_` rows are a browser, not a page, and cannot be pinned.
 * `now`: when the ask is made, for how long ago each page last posted.
 */
export function sessionHolders(input: {
	templateId: string;
	presence: readonly { device_id?: unknown; capabilities?: unknown; last_seen_at?: unknown }[];
	sessions: readonly { id?: unknown; device_id?: unknown; status?: unknown }[];
	now?: number;
}): SessionHolder[] {
	const out: SessionHolder[] = [];
	for (const row of input.presence) {
		const deviceId = text(row.device_id);
		if (!deviceId || deviceId.startsWith("pdev_") || out.some((h) => h.deviceId === deviceId)) continue;
		const caps = parseCapabilities(row.capabilities);
		const mine = input.sessions.filter((s) => text(s.device_id) === deviceId);
		const live = mine.find((s) => s.status === "live");
		const named = caps?.heldTemplateId;
		if (named !== undefined ? named !== input.templateId : !live) continue;
		out.push({
			deviceId,
			sessionId: text((live ?? mine[0])?.id),
			busy: caps?.busy === true,
			onScreen: caps?.editorOpen === true,
			...lastPresence(caps, row.last_seen_at, input.now),
		});
		if (out.length >= MAX_SAVE_FIRST_HOLDERS) break;
	}
	return out;
}

/** The save job's args: pinned to the page, and to its session when the registry pairs one. */
export function saveForRenderArgs(templateId: string, holder: SessionHolder): Record<string, unknown> {
	return {
		templateId,
		__deviceId: holder.deviceId,
		...(holder.sessionId ? { __sessionId: holder.sessionId } : {}),
	};
}

/** The page's answer, read defensively: anything but a save or nothing to save is not-saved. */
export function saveFirstOutcomeOf(answer: unknown, holder: Pick<SessionHolder, "sessionId" | "onScreen">): SaveFirstOutcome {
	const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
	const sessionId = text(a.sessionId) ?? holder.sessionId;
	const onScreen = typeof a.onScreen === "boolean" ? a.onScreen : holder.onScreen;
	switch (a.outcome) {
		case "saved":
			return { kind: "saved", sessionId, onScreen, savedVersion: text(a.savedVersion) };
		case "unchanged":
			return { kind: "unchanged", sessionId, onScreen };
		case "conflict":
			return {
				kind: "conflict",
				sessionId,
				onScreen,
				reason: text(a.reason) ?? "the template was saved elsewhere after that session loaded it",
			};
		case "skipped": {
			const code = typeof a.code === "string" && a.code in SAVE_SKIP_REASONS ? (a.code as SaveSkipCode) : null;
			if (code === "not-held") return { kind: "not-held", sessionId, onScreen };
			return {
				kind: "not-saved",
				sessionId,
				onScreen,
				reason: code ? SAVE_SKIP_REASONS[code] : (text(a.reason) ?? "that page did not save it"),
				remedy: code !== "read-only",
			};
		}
		default:
			return {
				kind: "not-saved",
				sessionId,
				onScreen,
				reason: text(a.reason) ? `its save failed: ${text(a.reason)}` : "that page did not say it saved",
				remedy: true,
			};
	}
}

/** How long ago, as a person reads it. */
function agoText(ms: number): string {
	return ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s ago` : `${Math.round(ms / 60_000)} min ago`;
}

/** " (last seen 3 min ago, probably closed or asleep)", or nothing when nothing is known. */
function lastSeenText(u: Unanswered): string {
	const parts: string[] = [];
	if (u.seenAgoMs !== null) parts.push(`last seen ${agoText(u.seenAgoMs)}`);
	if (u.silent) parts.push("probably closed or asleep");
	else if (u.visible === false) parts.push("in the background");
	return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** What a page that did not pick its save up did, after its subject. */
function unansweredDid(u: Unanswered): string {
	return u.silent || u.unsaved === false
		? `did not answer${lastSeenText(u)}`
		: `did not pick the save up within ${SAVE_FIRST_CLAIM_MS / 1000} s (busy with other work, set to Busy, or asleep in the background)`;
}

/**
 * A page that did not pick its save up, after its subject, with what that
 * leaves out (`what`: "render", or "run" for a Generate run): "did not answer
 * (last seen 3 min ago, probably closed or asleep), so any edits it had not
 * saved are not in this render".
 */
export function unansweredClause(u: Unanswered, what: "render" | "run"): string {
	if (u.unsaved === false) return `${unansweredDid(u)}, and had nothing unsaved then`;
	if (u.unsaved === true) return `${unansweredDid(u)}, and had unsaved edits when last seen, which are not in this ${what}`;
	return `${unansweredDid(u)}, so any edits it had not saved are not in this ${what}`;
}

/**
 * Whether a page that did not answer leaves out work known or likely to be
 * there: it said it held unsaved work, or it said nothing and is alive (it may
 * hold some, and a later render can save it). Nothing unsaved, or silent
 * having said nothing, is not.
 */
function unansweredMisses(u: Unanswered): boolean {
	return u.unsaved === true || (u.unsaved === null && !u.silent);
}

/** A page that did not pick its save up, as an outcome. */
function unansweredOutcome(
	holder: Pick<SessionHolder, "sessionId" | "onScreen" | "unsaved" | "visible" | "seenAgoMs">,
): Extract<SaveFirstOutcome, { kind: "not-saved" }> {
	const unanswered: Unanswered = {
		unsaved: holder.unsaved ?? null,
		visible: holder.visible ?? null,
		seenAgoMs: holder.seenAgoMs ?? null,
		silent: holderSilent(holder),
	};
	return {
		kind: "not-saved",
		sessionId: holder.sessionId,
		onScreen: holder.onScreen,
		reason: `the page holding it ${unansweredDid(unanswered)}${unanswered.unsaved === true ? ", and it had unsaved edits when last seen" : ""}`,
		remedy: unansweredMisses(unanswered),
		unanswered,
	};
}

/** Whether an outcome leaves work out of the render that is known or likely to be there. */
function missesWork(outcome: SaveFirstOutcome): boolean {
	if (outcome.kind !== "not-saved") return false;
	return outcome.unanswered ? unansweredMisses(outcome.unanswered) : true;
}

/** One read of the save job, as the relay's wait sees it. */
export type SaveFirstStep =
	| { kind: "wait"; claimed: boolean }
	| { kind: "done"; outcome: SaveFirstOutcome }
	/** Stop waiting; `cancel` the job when no page has taken it, so it does not run after the render. */
	| { kind: "give-up"; cancel: boolean; outcome: SaveFirstOutcome };

export function saveFirstStep(input: {
	row: { status?: unknown; result?: unknown; error?: unknown } | null;
	elapsedMs: number;
	/** A page took the job on an earlier read. */
	claimed: boolean;
	holder: Pick<SessionHolder, "sessionId" | "onScreen" | "unsaved" | "visible" | "seenAgoMs">;
	/** Another page holding the template has answered with it saved (saved, or nothing unsaved). */
	settled?: boolean;
}): SaveFirstStep {
	const { row, elapsedMs, holder } = input;
	const { sessionId, onScreen } = holder;
	if (row?.status === "done") return { kind: "done", outcome: saveFirstOutcomeOf(row.result, holder) };
	if (row?.status === "error") {
		return {
			kind: "done",
			outcome: {
				kind: "not-saved",
				sessionId,
				onScreen,
				reason: `its save failed: ${text(row.error) ?? "no reason given"}`,
				remedy: true,
			},
		};
	}
	const claimed = input.claimed || row?.status === "running";
	if (!claimed) {
		const unhurried = holderUnhurried(holder);
		if ((unhurried && input.settled) || elapsedMs >= (unhurried ? SAVE_FIRST_QUIET_CLAIM_MS : SAVE_FIRST_CLAIM_MS)) {
			return { kind: "give-up", cancel: true, outcome: unansweredOutcome(holder) };
		}
	}
	if (elapsedMs >= SAVE_FIRST_DONE_MS) {
		return {
			kind: "give-up",
			cancel: !claimed,
			outcome: {
				kind: "not-saved",
				sessionId,
				onScreen,
				reason: claimed
					? `its save was still running after ${SAVE_FIRST_DONE_MS / 1000} s (waiting on an upload, most likely); it lands when it finishes`
					: `the page holding it did not pick the save up within ${SAVE_FIRST_DONE_MS / 1000} s`,
				remedy: true,
			},
		};
	}
	return { kind: "wait", claimed };
}

/**
 * What the relay puts on the render's args (`__savedFirst`), read back when the
 * result reaches the caller. `current`: no work the pages holding the template
 * are known or likely to hold is missing from the render (each saved first,
 * had nothing unsaved, or did not answer having said it had none, or is
 * probably gone having said nothing); `saved`: a save was written for it.
 */
export interface SavedFirstStamp {
	saved: boolean;
	current: boolean;
	sessionId: string | null;
	onScreen: boolean;
	note: string;
	/** Not current: a later render can save it first. */
	remedy?: boolean;
}

function who(outcome: { sessionId: string | null; onScreen: boolean }): string {
	if (outcome.onScreen) {
		return outcome.sessionId ? `the editor open on screen (editor session ${outcome.sessionId})` : "the editor open on screen";
	}
	return outcome.sessionId ? `editor session ${outcome.sessionId}` : "the page holding it";
}

function capital(value: string): string {
	return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

function sentence(value: string): string {
	return value.replace(/[.\s]+$/, "");
}

export function savedFirstStamp(outcome: Extract<SaveFirstOutcome, { kind: "saved" | "unchanged" | "not-saved" }>): SavedFirstStamp {
	const base = { sessionId: outcome.sessionId, onScreen: outcome.onScreen };
	if (outcome.kind === "saved") {
		const version = outcome.savedVersion ? ` (version ${outcome.savedVersion})` : "";
		return {
			...base,
			saved: true,
			current: true,
			note: `Saved ${who(outcome)} onto the template first${version}, so this render is its work as it stood when the render was asked; that save is undone like any other, through the edit history it wrote.`,
		};
	}
	if (outcome.kind === "unchanged") {
		return {
			...base,
			saved: false,
			current: true,
			note: `${capital(who(outcome))} had nothing unsaved, so the saved template rendered is its work as it stands; nothing was saved.`,
		};
	}
	if (outcome.unanswered && !missesWork(outcome)) {
		// It did not answer, and nothing it is known or likely to hold is missing.
		const asItStands = outcome.unanswered.unsaved === false ? ", so the saved template rendered is its work as it stands; nothing was saved" : "";
		return {
			...base,
			saved: false,
			current: true,
			note: `${capital(who(outcome))} ${unansweredClause(outcome.unanswered, "render")}${asItStands}.`,
		};
	}
	return {
		...base,
		saved: false,
		current: false,
		remedy: outcome.remedy,
		note: `${capital(who(outcome))} was not saved first: ${sentence(outcome.reason)}.`,
	};
}

type HeldOutcome = Extract<SaveFirstOutcome, { kind: "saved" | "unchanged" | "not-saved" }>;

function isHeldOutcome(outcome: SaveFirstOutcome): outcome is HeldOutcome {
	return outcome.kind === "saved" || outcome.kind === "unchanged" || outcome.kind === "not-saved";
}

/** A page other than the one that answered, holding `template` ("it", or "template …"). */
function otherPage(outcome: { sessionId: string | null; onScreen: boolean }, template: string): string {
	if (outcome.onScreen) return `another page with ${template} open in the editor`;
	return outcome.sessionId ? `another page's editor session ${outcome.sessionId}` : `another page holding ${template}`;
}

/**
 * One template's outcomes, one page each, in order of importance: a save,
 * then a page with nothing unsaved, then what each other page came to, named
 * as another page once one has answered for the template, so a page that did
 * not answer is not said first. `templateId` null: the render's own template.
 */
function templateLines(templateId: string | null, outcomes: readonly HeldOutcome[], what: "render" | "run"): string[] {
	const rank = { saved: 0, unchanged: 1, "not-saved": 2 } as const;
	const ordered = [...outcomes].sort((a, b) => rank[a.kind] - rank[b.kind]);
	const answered = ordered.some((o) => o.kind !== "not-saved");
	const of = templateId ? ` (template ${templateId})` : "";
	return ordered.map((o) => {
		if (o.kind === "saved") {
			const version = o.savedVersion ? ` (version ${o.savedVersion})` : "";
			return `Saved ${who(o)} onto ${templateId ? `template ${templateId}` : "the template"} first${version}.`;
		}
		if (o.kind === "unchanged") return `${capital(who(o))}${of} had nothing unsaved.`;
		const subject = answered ? capital(otherPage(o, templateId ? `template ${templateId}` : "it")) : `${capital(who(o))}${of}`;
		if (o.unanswered && (answered || !missesWork(o))) return `${subject} ${unansweredClause(o.unanswered, what)}.`;
		return `${subject} was not saved first: ${sentence(o.reason)}.`;
	});
}

/**
 * The stamp for every page holding the render's template: one page's as
 * savedFirstStamp says it, several in order of importance (templateLines).
 * `sessionId` and `onScreen` are those of the page whose work is missing, when
 * one is, for the copy note.
 */
function savedFirstStampOf(outcomes: readonly HeldOutcome[]): SavedFirstStamp {
	if (outcomes.length === 1) return savedFirstStamp(outcomes[0]);
	const missing = outcomes.filter(missesWork);
	const lead = missing[0] ?? outcomes.find((o) => o.kind === "saved") ?? outcomes[0];
	const saved = outcomes.some((o) => o.kind === "saved");
	const current = missing.length === 0;
	const closing = !current
		? ""
		: saved
			? " This render is the template as it was saved for it; a save is undone like any other, through the edit history it wrote."
			: " The saved template rendered is their work as it stands; nothing was saved.";
	return {
		sessionId: lead.sessionId,
		onScreen: lead.onScreen,
		saved,
		current,
		...(current ? {} : { remedy: missing.some((o) => o.kind === "not-saved" && o.remedy) }),
		note: `${templateLines(null, outcomes, "render").join(" ")}${closing}`,
	};
}

function readStamp(raw: unknown): SavedFirstStamp | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const s = raw as Record<string, unknown>;
	const note = text(s.note);
	if (typeof s.saved !== "boolean" || typeof s.current !== "boolean" || !note) return null;
	return {
		saved: s.saved,
		current: s.current,
		sessionId: text(s.sessionId),
		onScreen: s.onScreen === true,
		note,
		remedy: s.remedy !== false,
	};
}

/**
 * The fields a finished render adds for its stamp, or null with none (no page
 * held a session of the template when it was asked, or a render from before).
 * `fromSaved` stays true: the render is the saved template, now with the
 * session's work in it when `savedFirst` (or `savedFirstNote`) says so.
 */
export function savedFirstFields(raw: unknown): Record<string, unknown> | null {
	const stamp = readStamp(raw);
	if (!stamp) return null;
	if (stamp.current) return { savedFirst: stamp.saved, savedFirstNote: stamp.note };
	const missing = `Rendered the template as last saved, so edits ${who(stamp)} has not saved are not in it`;
	return {
		// Another page holding it may have saved it first.
		savedFirst: stamp.saved,
		savedFirstReason: stamp.note,
		savedCopyNote: stamp.remedy
			? `${missing}: render again once that page can save (each render saves it first), or render the session itself (editor_render_preview for a still, editor_export_video).`
			: `${missing}, and cannot be: they are not on a template this account can save onto.`,
	};
}

/** Added to a refusal of the render itself: why its session was not saved first, when it was not. */
export function savedFirstRefusalNote(raw: unknown): string {
	const stamp = readStamp(raw);
	return stamp && !stamp.current ? ` ${stamp.note}` : "";
}

/** The refusal when a holder's save was refused because the template moved on: nothing renders. */
export function saveFirstConflictMessage(
	tool: string,
	templateId: string,
	outcome: { sessionId: string | null; onScreen: boolean; reason: string },
	/** "Not generated" for a Generate run (runSaveFirstVerdict). */
	lead = "Nothing was rendered",
): string {
	const said = `${lead}: ${who(outcome)} was to be saved onto template ${templateId} first, and that save was refused because ${sentence(outcome.reason)}. Nothing was overwritten.`;
	if (outcome.onScreen) {
		return `${said} The editor on screen shows a banner asking which copy to keep (load the newer one, keep both, or overwrite it); once that is settled, call ${tool} again.`;
	}
	const session = outcome.sessionId ? `sessionId: "${outcome.sessionId}", ` : "";
	return `${said} Settle it, then call ${tool} again: editor_open { templateId: "${templateId}" } loads the newer version (redo the session's edits there), editor_save_template { ${session}asNew: true } keeps the session's work as a new template, or editor_save_template { ${session}templateId: "${templateId}", force: true } overwrites the newer save.`;
}

/**
 * What the render does with the holders' outcomes: go ahead as before (no page
 * held a session of it), go ahead with the stamp, or render nothing.
 */
export type SaveFirstVerdict =
	| { kind: "as-before" }
	| { kind: "stamped"; stamp: SavedFirstStamp }
	| { kind: "refused"; message: string };

/** Every holder's outcome (saveSessionHoldersFirst), or one: a conflict on any stops the render. */
export function saveFirstVerdict(
	tool: string,
	templateId: string,
	outcomes: SaveFirstOutcome | readonly SaveFirstOutcome[] | null,
): SaveFirstVerdict {
	const all: readonly SaveFirstOutcome[] = outcomes === null ? [] : "kind" in outcomes ? [outcomes] : outcomes;
	const conflict = all.find((o) => o.kind === "conflict");
	if (conflict) return { kind: "refused", message: saveFirstConflictMessage(tool, templateId, conflict) };
	const held = all.filter(isHeldOutcome);
	if (held.length === 0) return { kind: "as-before" };
	return { kind: "stamped", stamp: savedFirstStampOf(held) };
}

// ─── A tab holding another template's session ───────────────────────────────
//
// When the only tab that could take a render refuses it because it holds an
// editor session of ANOTHER template (lib/mcp/page-runner.ts parkCandidates),
// that tab saves the session onto its own template, the save above, and then
// parks it the way a quiet session parks (services/editor-session-idle.ts:
// hibernated, woken by the next call against it). The tab then holds nothing
// and takes the render. A refused or failed save parks nothing, nor does a
// tab running a Generate run or another job, and the render goes elsewhere as
// before. The editor on screen is never parked.

/** The park job's arg naming the template the page is being freed for. */
export const PARK_FOR_ARG = "__parkFor";

/** Tabs asked to park for one render, one after another. */
export const MAX_PARK_ATTEMPTS = 2;

/**
 * The park job's args: SAVE_FOR_RENDER_TOOL for the session's own template,
 * pinned to the page only. Not to the session: a park waits while a job for
 * that session is queued (editor-session-idle's parkHeldSession), and a job
 * pinned to it would be one.
 */
export function parkForRenderArgs(templateId: string, deviceId: string, forTemplateId: string): Record<string, unknown> {
	return { templateId, [PARK_FOR_ARG]: forTemplateId, __deviceId: deviceId };
}

/** What asking one tab to park came to. */
export type ParkForRenderOutcome =
	| { kind: "parked"; templateId: string; sessionId: string | null; saved: boolean; savedVersion: string | null }
	/** `saved`: the save landed but the session is still held. */
	| { kind: "not-parked"; templateId: string; sessionId: string | null; saved: boolean; reason: string };

/** The park's answer: the save's outcome (saveFirstOutcomeOf) and whether it parked. */
export function parkOutcomeOf(templateId: string, outcome: SaveFirstOutcome, answer: unknown): ParkForRenderOutcome {
	const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
	const { sessionId } = outcome;
	switch (outcome.kind) {
		case "saved":
		case "unchanged": {
			const saved = outcome.kind === "saved";
			if (a.parked === true) {
				return { kind: "parked", templateId, sessionId, saved, savedVersion: outcome.kind === "saved" ? outcome.savedVersion : null };
			}
			return { kind: "not-parked", templateId, sessionId, saved, reason: text(a.parkReason) ?? "that page did not say it parked it" };
		}
		case "conflict":
			return { kind: "not-parked", templateId, sessionId, saved: false, reason: `its save was refused because ${sentence(outcome.reason)}` };
		case "not-held":
			return { kind: "not-parked", templateId, sessionId, saved: false, reason: SAVE_SKIP_REASONS["not-held"] };
		default:
			return { kind: "not-parked", templateId, sessionId, saved: false, reason: outcome.reason };
	}
}

/** Rides the render's args as `__parkedSession`, and is the result's `parkedSession`. */
export interface ParkedSessionStamp {
	sessionId: string | null;
	/** The parked session's template, not the one rendered. */
	templateId: string;
	/** A save was written first; false when nothing was unsaved. */
	saved: boolean;
	note: string;
}

/**
 * Undo after a wake, as the wake is: the save writes the session's undo steps
 * into the template's edit history, and the wake puts them back under the
 * session's undo (editor-session-load.ts restoreSavedEditHistory), as the
 * editor on screen does when it opens the template, so the woken session's
 * next save keeps them.
 */
export const PARKED_UNDO_NOTE =
	"Its latest undo steps (up to 120, or 256 KB) were saved with the template, and the wake puts them back, so undo in that session goes on from where it was and its next save keeps them.";

export function parkedSessionStamp(outcome: Extract<ParkForRenderOutcome, { kind: "parked" }>): ParkedSessionStamp {
	const session = outcome.sessionId ? `editor session ${outcome.sessionId}` : "an editor session";
	const version = outcome.savedVersion ? ` (version ${outcome.savedVersion})` : "";
	const how = outcome.saved
		? `so its work was saved onto that template first${version} and the session parked, as a quiet session is`
		: "with nothing unsaved, so the session was parked without a save, as a quiet session is";
	return {
		sessionId: outcome.sessionId,
		templateId: outcome.templateId,
		saved: outcome.saved,
		note: `The only tab that could take this render held ${session} of template ${outcome.templateId}, ${how}. The next editor_* call with that sessionId wakes it from the saved template. ${PARKED_UNDO_NOTE}`,
	};
}

/** The stamp read back off the render's args, or null. */
export function parkedSessionField(raw: unknown): ParkedSessionStamp | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const s = raw as Record<string, unknown>;
	const templateId = text(s.templateId);
	const note = text(s.note);
	if (!templateId || !note || typeof s.saved !== "boolean") return null;
	return { sessionId: text(s.sessionId), templateId, saved: s.saved, note };
}

/** A finished render that a session was parked for says so (`parkedSession`). */
export function withParkedSession(result: unknown, raw: unknown): unknown {
	const parked = parkedSessionField(raw);
	if (!parked || !result || typeof result !== "object" || Array.isArray(result)) return result;
	return { ...(result as Record<string, unknown>), parkedSession: parked };
}

/** Added to the refusal when the tab asked to park did not. */
export function notParkedNote(outcome: Extract<ParkForRenderOutcome, { kind: "not-parked" }>): string {
	const session = outcome.sessionId ? `Editor session ${outcome.sessionId}` : "The editor session";
	const what = outcome.saved ? "was saved onto it but not parked" : "was not saved and parked";
	return ` ${session} of template ${outcome.templateId}, in the tab that could otherwise take it, ${what} to make room: ${sentence(outcome.reason)}.`;
}

// ─── The editor on screen, holding another template ─────────────────────────
//
// A render of one template while the editor on screen shows another saves that
// one too, without waiting for it (lib/mcp/save-first-relay.ts
// saveOnScreenOthers): saving is undoable, and nothing on screen is replaced;
// the render goes to another page or a cloud editor as before.

/** Pages with the editor on screen holding a template other than `templateId`, and that template. Busy pages are left alone. */
export function onScreenOtherHolders(input: {
	templateId: string;
	presence: readonly { device_id?: unknown; capabilities?: unknown }[];
}): Array<{ templateId: string; holder: SessionHolder }> {
	const out: Array<{ templateId: string; holder: SessionHolder }> = [];
	for (const row of input.presence) {
		const deviceId = text(row.device_id);
		if (!deviceId || deviceId.startsWith("pdev_") || out.some((o) => o.holder.deviceId === deviceId)) continue;
		const caps = parseCapabilities(row.capabilities);
		const held = caps?.heldTemplateId;
		if (caps?.editorOpen !== true || caps.busy === true || !held || held === input.templateId) continue;
		out.push({ templateId: held, holder: { deviceId, sessionId: null, busy: false, onScreen: true } });
		if (out.length >= MAX_SAVE_FIRST_HOLDERS) break;
	}
	return out;
}

// ─── A Generate run ─────────────────────────────────────────────────────────
//
// generate_run, generate_videos_from_csv and generate_videos_from_clips render
// saved templates too (lib/bulk-generate/run-merge.ts reads each from the
// server), so before one is queued the pages holding a session of a template
// it renders save it (lib/mcp/save-first-relay.ts saveRunTemplatesFirst),
// within the same bounds and with the same outcomes. A conflict on any stops
// the run, as the run's own page does (editor/generate/save-before-generate.ts).

export const GENERATE_RUN_TOOLS: ReadonlySet<string> = new Set([
	"generate_run",
	"generate_videos_from_csv",
	"generate_videos_from_clips",
]);

/** Pages saved for one run, across its templates. */
export const MAX_RUN_SAVE_HOLDERS = 6;

export interface RunSaveOutcome {
	templateId: string;
	outcome: SaveFirstOutcome;
}

/**
 * Each template's pages, the templates in the order the run named them: what
 * each came to, in order of importance (templateLines), then what the run
 * renders. "Run again" only when work is known or likely to be missing and a
 * later run can save it.
 */
export function runSaveFirstVerdict(tool: string, outcomes: readonly RunSaveOutcome[] | null): SaveFirstVerdict {
	const held = (outcomes ?? []).filter((o) => o.outcome.kind !== "not-held");
	if (held.length === 0) return { kind: "as-before" };
	for (const { templateId, outcome } of held) {
		if (outcome.kind === "conflict") {
			return { kind: "refused", message: saveFirstConflictMessage(tool, templateId, outcome, "Not generated") };
		}
	}
	const byTemplate = new Map<string, HeldOutcome[]>();
	for (const { templateId, outcome } of held) {
		if (isHeldOutcome(outcome)) byTemplate.set(templateId, [...(byTemplate.get(templateId) ?? []), outcome]);
	}
	const all = [...byTemplate.values()].flat();
	const missing = all.filter(missesWork);
	const saved = all.some((o) => o.kind === "saved");
	const current = missing.length === 0;
	const remedy = missing.some((o) => o.kind === "not-saved" && o.remedy);
	const closing = !current
		? `The run renders those templates as last saved, so edits not saved there are not in its videos${remedy ? "; run again once those pages can save (each run saves them first)" : ""}.`
		: !saved
			? "The run renders those templates as they stand; nothing was saved."
			: all.some((o) => o.kind === "not-saved")
				? "The run renders those templates as saved for it; a save is undone like any other, through the edit history it wrote."
				: "The run renders those templates as their sessions held them when it was asked; a save is undone like any other, through the edit history it wrote.";
	const lead = missing[0] ?? all.find((o) => o.kind === "saved") ?? all[0];
	const lines = [...byTemplate].flatMap(([templateId, list]) => templateLines(templateId, list, "run"));
	return {
		kind: "stamped",
		stamp: {
			saved,
			current,
			sessionId: lead.sessionId,
			onScreen: lead.onScreen,
			note: `${lines.join(" ")} ${closing}`,
			...(current ? {} : { remedy }),
		},
	};
}

/** A finished Generate run's fields for its stamp (`savedFirst`, and the note or the reason), or the result as it was. */
export function withRunSavedFirst(tool: string, result: unknown, raw: unknown): unknown {
	if (!GENERATE_RUN_TOOLS.has(tool)) return result;
	const stamp = readStamp(raw);
	if (!stamp || !result || typeof result !== "object" || Array.isArray(result)) return result;
	// Not current: another page may still have saved one of its templates first.
	const fields = stamp.current
		? { savedFirst: stamp.saved, savedFirstNote: stamp.note }
		: { savedFirst: stamp.saved, savedFirstReason: stamp.note };
	return { ...(result as Record<string, unknown>), ...fields };
}
