/**
 * save-before-generate.ts — a Generate run saves the template it renders first.
 *
 * The owner's rule (2026-11-19): a render is of the up-to-date template. A
 * Generate run reads every template it renders from the server
 * (lib/bulk-generate/run-merge.ts, fetchTemplateEdit), never from the editor,
 * so edits not yet saved would be missing from every video it makes. When this
 * page holds one of those templates (the editor on screen, or an agent's
 * session on a page without one), it is saved first, the way a render saves it
 * (services/save-for-render.ts): on screen through the host's save, only onto
 * this account's own template (not a built-in, a shared one or a guest's local
 * copy), only when something is unsaved, and not with a Merge Data row
 * previewed. The save holds the generation slot, so it waits for a run still
 * rendering in this tab, and no run swaps the store's project while it saves.
 *
 * Before that, the user's other pages holding a session of a template the run
 * renders are asked to save it: the server asks them (app/api/mcp/save-first,
 * lib/mcp/save-first-relay.ts saveRunTemplatesFirst), as it does before it
 * queues an agent's generate_* call, and answers once those saves have landed
 * or their bounds have passed. A refusal because the template moved on stops
 * the run; a page that could not save lets it go ahead, and the status line
 * says so. That ask is made outside the generation slot and before this page's
 * save. It touches nothing in this page, so holding the slot through it would
 * only hold back a render queued in this tab while other pages answer (up to
 * about 40 s when one does not take its save). And with this page's save after
 * it, a template this page and another both hold with unsaved edits is refused
 * here, where the banner above the editor asks which copy to keep, rather than
 * in another tab out of sight.
 */

import { type RunSaveOutcome, type SaveFirstOutcome, unansweredClause } from "@/lib/mcp/save-first";
import { getEditorHost } from "@/packages/editor-host";

/** Why a run did not start, when the save it waited on was refused or failed. */
export function notSavedMessage(answer: {
	outcome: string;
	templateId: string;
	onScreen: boolean;
	reason?: string;
}): string | null {
	const reason = answer.reason ?? "no reason given";
	if (answer.outcome === "conflict") {
		return answer.onScreen
			? "Not generated: this template was saved somewhere else after it was opened here, so it was not saved over that. The banner above the editor asks which copy to keep; once that is settled, generate again."
			: `Not generated: this page's session of template ${answer.templateId} was to be saved first, and that save was refused because ${reason}. Nothing was overwritten. Settle it, then run again: editor_open loads the newer version, or editor_save_template saves the session's work (asNew: true for a new template).`;
	}
	if (answer.outcome === "failed") {
		return `Not generated: the template could not be saved first (${reason}). A Generate run renders the template as saved, so its videos would be missing the latest changes. Save it, then generate again.`;
	}
	return null;
}

/** The run's arguments the server finds its templates by (lib/mcp/save-first-relay.ts generateRunTemplateIds). */
export interface GenerateRunArgs {
	pipelineId?: string | null;
	/** The group selected (a folder: every video in it), when no slots are named. */
	groupId?: string | null;
	slots?: ReadonlyArray<{ groupId: string; ratioId: string }>;
	importIds?: readonly string[];
	/** The rows are a CSV's, so no row's fork is rendered. */
	csv?: boolean;
}

/** What the other pages' saves mean for the run: it does not start, or it goes ahead with a note for the status line. */
export type OtherPagesResult = { stop: string } | { note: string } | null;

function sentence(value: string): string {
	return value.replace(/[.\s]+$/, "");
}

function otherPageConflictMessage(
	templateId: string,
	outcome: { sessionId?: string | null; onScreen?: boolean; reason?: string },
): string {
	const where = outcome.onScreen
		? "open in the editor in another of your pages"
		: `held by an agent's editor session${outcome.sessionId ? ` (${outcome.sessionId})` : ""} in another of your pages`;
	const said = `Not generated: template ${templateId} is ${where}, and saving it there first was refused because ${sentence(outcome.reason || "no reason given")}. Nothing was overwritten.`;
	return outcome.onScreen
		? `${said} The editor there shows a banner asking which copy to keep; once that is settled, generate again.`
		: `${said} Settle it, then generate again: editor_open loads the newer version into that session, or editor_save_template saves its work (asNew: true for a new template).`;
}

/**
 * What one template's pages came to, when one did not save it: a save (or
 * nothing unsaved) in another page first, then each page that did not save,
 * so a page that did not answer is not said first. A page that did not pick
 * its save up says what its last presence had (lib/mcp/save-first.ts
 * unansweredClause): whether it was probably closed, and whether it had
 * anything unsaved.
 */
function notSavedLines(templateId: string, list: readonly SaveFirstOutcome[]): string[] {
	const notSaved = list.filter((o) => o.kind === "not-saved");
	if (notSaved.length === 0) return [];
	const saved = list.some((o) => o.kind === "saved");
	const answered = saved || list.some((o) => o.kind === "unchanged");
	const lines = answered
		? [`Template ${templateId} ${saved ? "was saved first" : "had nothing unsaved"} in another of your pages.`]
		: [];
	for (const o of notSaved) {
		if (!answered && !o.unanswered) {
			lines.push(`Template ${templateId} was not saved first in another of your pages, so the run renders it as last saved: ${sentence(o.reason || "no reason given")}.`);
			continue;
		}
		const page = answered ? "Another page holding it" : `A page holding template ${templateId}`;
		lines.push(o.unanswered ? `${page} ${unansweredClause(o.unanswered, "run")}.` : `${page} was not saved first: ${sentence(o.reason || "no reason given")}.`);
	}
	return lines;
}

/**
 * Read the server's answer for the user's other pages (a SaveFirstVerdict with
 * each page's outcome): stop the run when a page's save was refused because
 * the template moved on, go ahead with a note when a page did not save it
 * (notSavedLines), and say nothing when every page saved or had nothing
 * unsaved (or none held one).
 */
export function otherPagesMessage(answer: unknown): OtherPagesResult {
	if (!answer || typeof answer !== "object") return null;
	const a = answer as { kind?: unknown; message?: unknown; stamp?: { current?: unknown; note?: unknown }; outcomes?: unknown };
	const outcomes = (Array.isArray(a.outcomes) ? a.outcomes : []).filter(
		(o): o is RunSaveOutcome =>
			!!o && typeof o === "object" && typeof (o as RunSaveOutcome).templateId === "string" && !!(o as RunSaveOutcome).outcome,
	);
	if (a.kind === "refused") {
		const conflict = outcomes.find((o) => o.outcome.kind === "conflict");
		if (conflict) return { stop: otherPageConflictMessage(conflict.templateId, conflict.outcome) };
		return {
			stop:
				typeof a.message === "string" && a.message
					? a.message
					: "Not generated: a template this run renders could not be saved first in another of your pages.",
		};
	}
	if (a.kind !== "stamped") return null;
	const byTemplate = new Map<string, SaveFirstOutcome[]>();
	for (const { templateId, outcome } of outcomes) byTemplate.set(templateId, [...(byTemplate.get(templateId) ?? []), outcome]);
	const lines = [...byTemplate].flatMap(([templateId, list]) => notSavedLines(templateId, list));
	if (lines.length > 0) return { note: lines.join(" ") };
	return a.stamp?.current === false && typeof a.stamp.note === "string" ? { note: a.stamp.note } : null;
}

/** How long a run waits for the server: a page's save waits up to 10 s to be taken and 30 s to finish. */
const OTHER_PAGES_TIMEOUT_MS = 60_000;
/** Past this the status line says what the run waits for; a quick answer shows nothing. */
const OTHER_PAGES_STATUS_AFTER_MS = 400;

/**
 * Ask the server to save the run's templates where the user's other pages hold
 * them, and read what came of it (otherPagesMessage). Not asked for a guest
 * (no account, so no other page to reach), nor for a run an agent's generate_*
 * call queued to this page: the relay asked those pages before it queued it
 * (lib/mcp/relay.ts saveTemplateSessionFirst). An ask that fails lets the run
 * go ahead, with a note.
 */
export async function saveOtherPagesFirst(opts: {
	run: GenerateRunArgs;
	templateIds: readonly string[];
	onStatus?: (message: string) => void;
	/** Tests. */
	fetch?: typeof fetch;
}): Promise<OtherPagesResult> {
	const [{ activeJobSession }, { GENERATE_RUN_TOOLS }, { getDeviceId }] = await Promise.all([
		import("../../services/editor-session-realm"),
		import("@/lib/mcp/save-first"),
		import("@/lib/clip/claim"),
	]);
	if (!getEditorHost().sync.account || GENERATE_RUN_TOOLS.has(activeJobSession()?.tool ?? "")) return null;
	const slow = setTimeout(
		() => opts.onStatus?.("Saving this run's templates in your other pages first…"),
		OTHER_PAGES_STATUS_AFTER_MS,
	);
	try {
		const res = await (opts.fetch ?? fetch)("/api/mcp/save-first", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			signal: AbortSignal.timeout(OTHER_PAGES_TIMEOUT_MS),
			body: JSON.stringify({ tool: "generate_run", ...opts.run, templateIds: opts.templateIds, deviceId: getDeviceId() }),
		});
		// Not signed in as far as the server can tell, or nothing to look up: nothing was asked.
		if (res.status === 401 || res.status === 400) return null;
		if (!res.ok) throw new Error(`the server answered ${res.status}`);
		return otherPagesMessage(await res.json());
	} catch (err) {
		const why =
			(err as { name?: unknown } | null)?.name === "TimeoutError"
				? "the server did not answer within a minute"
				: sentence(err instanceof Error ? err.message : String(err)) || "the server could not be reached";
		return {
			note: `Your other pages were not asked to save this run's templates first (${why}), so the run renders them as last saved.`,
		};
	} finally {
		clearTimeout(slow);
	}
}

/**
 * Save the templates the run renders where they are held: the user's other
 * pages through the server (with `run`; saveOtherPagesFirst), then this
 * page's. Resolves to null to go on, or to why the run must not start: a
 * page's save was refused because the template was saved elsewhere since it
 * was loaded (on screen here, the host's banner asks which copy to keep), or
 * this page's save failed and the run would render the saved copy without the
 * latest changes.
 */
export async function saveBeforeGenerate(opts: {
	/** Every template the run renders. */
	templateIds: Iterable<string>;
	/** The run's arguments: with them, the user's other pages holding its templates save first. */
	run?: GenerateRunArgs;
	onStatus?: (message: string) => void;
}): Promise<string | null> {
	const ids = new Set<string>();
	for (const id of opts.templateIds) if (id?.trim()) ids.add(id.trim());
	if (ids.size === 0) return null;
	// Outside the slot, and before this page's save (the head of this file says why).
	const others = opts.run ? await saveOtherPagesFirst({ run: opts.run, templateIds: [...ids], onStatus: opts.onStatus }) : null;
	if (others && "stop" in others) return others.stop;
	const notSaved = await saveThisPageFirst(ids, opts);
	if (notSaved) return notSaved;
	// After this page's save, whose status would otherwise replace it.
	if (others) opts.onStatus?.(others.note);
	return null;
}

/** This page's session of a template the run renders, saved under the generation slot. */
async function saveThisPageFirst(
	ids: ReadonlySet<string>,
	opts: { onStatus?: (message: string) => void },
): Promise<string | null> {
	const [{ getEditorTemplateId }, { heldEditorSession }, { visibleEditorOpen }] = await Promise.all([
		import("../editor-template-id"),
		import("../../services/editor-session-realm"),
		import("@/lib/mcp/visible-editor"),
	]);
	// Read off the page, not the store, which a run still rendering may hold.
	const templateId = [getEditorTemplateId(), heldEditorSession()?.templateId].find(
		(id): id is string => !!id && ids.has(id),
	);
	if (!templateId) return null;
	// A guest's copy, a built-in or a shared template: the editor on screen saves
	// none of them for a render, so there is nothing to wait for.
	if (
		visibleEditorOpen() &&
		(window as unknown as { __mediaEditorCanTagCurrent?: boolean }).__mediaEditorCanTagCurrent !== true
	) {
		return null;
	}
	const [{ withGenerationSlot, isGenerationActive, getWaitingCount }, { saveHeldTemplateForRender }] =
		await Promise.all([import("@/lib/editor/generation-queue"), import("../../services/save-for-render")]);
	if (isGenerationActive() || getWaitingCount() > 0) {
		opts.onStatus?.("Waiting for the render under way, then saving the template…");
	}
	const answer = await withGenerationSlot(() => {
		opts.onStatus?.("Saving the template first…");
		return saveHeldTemplateForRender({ templateId }, { onScreen: true });
	});
	return notSavedMessage(answer);
}
