/**
 * What this page last loaded or saved of a template, and what to do when a save
 * is refused because the row has moved on.
 *
 * The editor's Save and autosave used to send the whole edit with no version,
 * so a tab left open wrote its older copy over anything saved since: an agent's
 * work through the MCP, another tab, another device. The route already refuses
 * a save that names an older `updated_at` (lib/template/version.ts); only the
 * idle park sent one. Now every edit save does.
 *
 * `updated_at` moves on every write to the row, though, not only when the edit
 * changes: a rename, a change of projects, lineage. Calling each of those a
 * conflict would cry wolf, so a refused save reads the row and compares its
 * edit with the one this page last loaded or saved. The same edit means only
 * the row's other fields changed: take the new version and save again. A
 * different edit is someone else's work, and the person decides.
 */

import { historyBaseKeys, withEditHistoryJson } from "@/packages/actioneditor-editor/stores/history-persistence";
import { isLocalTemplateId } from "../editor/session";
import { TEMPLATE_CHANGED } from "./version";

/** JSON with object keys in order: Postgres jsonb hands keys back in its own. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		const source = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(source).sort()) out[key] = canonical(source[key]);
		return out;
	}
	return value;
}

/** A short stable print of an edit, the same whatever order its keys come in. */
export function editFingerprint(edit: unknown): string {
	let text: string;
	try {
		// Through JSON first, so undefined fields and -0 read as the stored row does.
		text = JSON.stringify(canonical(JSON.parse(JSON.stringify(edit ?? null))));
	} catch {
		return "";
	}
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${text.length}:${h.toString(16)}`;
}

/**
 * The print of an edit but for its undo steps. The row can hold other steps
 * than the save that wrote it sent: the route keeps those of other sessions.
 */
export function contentFingerprint(edit: unknown): string {
	return editFingerprint(withEditHistoryJson(edit, ""));
}

export interface SyncedTemplate {
	updatedAt: string;
	/** Fingerprint of the row's edit at that version; "" when it was not known. */
	fingerprint: string;
}

const synced = new Map<string, SyncedTemplate>();

/**
 * Per template, the keys of the edit-history steps this page has had: those in
 * the row its load put back on the undo stack, or those its save wrote from
 * there (historyBaseKeys, which leaves out the superseded). Every edit save
 * sends them as `history_base`, and the route keeps each step in the row that
 * is not among them: one another session saved since (history-persistence.ts).
 * Noted only where the steps reached the undo stack or came from it, so not
 * by a Generate run's load, whose project is not the page's.
 */
const historyBases = new Map<string, string[]>();

/** The steps of the template's edit history this page has had, for a save to send; null when not known. */
export function historyBaseFor(templateId: string | null | undefined): string[] | null {
	const id = templateId?.trim();
	return id ? (historyBases.get(id) ?? null) : null;
}

/** This page now has the edit history in `edit` (or in anything with its `merge` list): it loaded it into its undo stack, or wrote it. */
export function noteHistoryBase(templateId: string | null | undefined, edit: unknown): void {
	const id = templateId?.trim();
	if (id) historyBases.set(id, historyBaseKeys(edit));
}

/** This page's copy of the template matches the row at `updatedAt`: just loaded, or just saved. */
export function noteTemplateSynced(
	templateId: string | null | undefined,
	updatedAt: unknown,
	edit?: unknown,
): void {
	const id = templateId?.trim();
	if (!id) return;
	if (typeof updatedAt !== "string" || !updatedAt || Number.isNaN(new Date(updatedAt).getTime())) {
		// A save whose answer carried no version: what is held is no longer known.
		synced.delete(id);
		return;
	}
	synced.set(id, {
		updatedAt,
		fingerprint: edit === undefined ? (synced.get(id)?.fingerprint ?? "") : editFingerprint(edit),
	});
}

/**
 * What the editor holds was made on this earlier state of the row: changes
 * kept in this browser and brought back after the row was saved again
 * (services/unsaved-copy.ts). Saving them is then refused like any save on an
 * older version, and the person is asked.
 */
export function noteTemplateBasedOn(
	templateId: string,
	base: { version: string; print: string; history: string[] | null },
): void {
	synced.set(templateId, { updatedAt: base.version, fingerprint: base.print });
	if (base.history) historyBases.set(templateId, base.history);
	else historyBases.delete(templateId);
}

export function syncedTemplate(templateId: string | null | undefined): SyncedTemplate | null {
	const id = templateId?.trim();
	return id ? (synced.get(id) ?? null) : null;
}

/**
 * After this page wrote the edit: the row's answer is the version to save onto
 * next, and its edit (the route may rewrite caption sources) is what this page
 * now holds. Returns that version, or null when the answer carried none. Then
 * the version held stays, beside the edit just written: the next save is
 * refused once, finds this page's own edit in the row, and goes again on the
 * row's version.
 */
export function recordSavedRow(
	templateId: string,
	body: unknown,
	sentEdit: unknown,
): string | null {
	const row = (body && typeof body === "object" ? body : {}) as { updated_at?: unknown; edit?: unknown };
	const version = typeof row.updated_at === "string" && row.updated_at ? row.updated_at : null;
	const written = row.edit && typeof row.edit === "object" ? row.edit : sentEdit;
	noteTemplateSynced(templateId, version ?? syncedTemplate(templateId)?.updatedAt ?? null, written);
	// The steps written came from this page's undo stack (the route's merge adds
	// only superseded ones, which it never had).
	noteHistoryBase(templateId, written);
	return version;
}

/**
 * After this page wrote other fields (its projects, a name): the version moved,
 * but take it only while the row's edit is still the one held. That write is
 * not version-checked, so a save made elsewhere just before it would otherwise
 * be adopted unseen, and this page's next save would go over it.
 */
export function adoptVersionIfEditUnchanged(templateId: string, body: unknown): string | null {
	const row = (body && typeof body === "object" ? body : {}) as { updated_at?: unknown; edit?: unknown };
	const held = syncedTemplate(templateId);
	if (typeof row.updated_at !== "string" || !row.updated_at || !held?.fingerprint) return null;
	if (row.edit === undefined || editFingerprint(row.edit) !== held.fingerprint) return null;
	noteTemplateSynced(templateId, row.updated_at);
	return row.updated_at;
}

/** Tests only. */
export function resetSyncedTemplates(): void {
	synced.clear();
	historyBases.clear();
}

/** A refused save that means "the row moved on", as opposed to a read-only built-in (also a 409). */
export function isTemplateChangedResponse(status: number, body: unknown): boolean {
	return (
		status === 409 &&
		!!body &&
		typeof body === "object" &&
		(body as { error?: unknown }).error === TEMPLATE_CHANGED
	);
}

export type RefusedSaveDecision =
	/** Only the row's other fields changed, or it already holds what is being saved: save again on the new version. */
	| "retry"
	/** No changes here to lose: open the newer version. */
	| "load-newer"
	/** Both sides changed the edit: the person chooses. */
	| "conflict";

export function decideRefusedSave(input: {
	/** Fingerprint of the row's edit as it is now; "" when it could not be read. */
	serverFingerprint: string;
	/** Fingerprint this page recorded when it last loaded or saved the row. */
	syncedFingerprint: string | null | undefined;
	/** Fingerprint of the edit this save is trying to write. */
	outgoingFingerprint?: string | null;
	/** The page's project differs from what it last saved; null when that is not known yet. */
	hasUnsavedChanges: boolean | null;
	/**
	 * This save already named a version read just before it (a retry, or the
	 * banner's "Keep mine"): being refused again means a further save landed.
	 */
	alreadyRetried: boolean;
}): RefusedSaveDecision {
	const server = input.serverFingerprint;
	const held = input.syncedFingerprint || "";
	const outgoing = input.outgoingFingerprint || "";
	if (!server || input.alreadyRetried) return "conflict";
	// The row's edit is the one this page holds, or already the one being
	// written: only its other fields moved (a rename, its projects, lineage).
	if (server === held || server === outgoing) return "retry";
	// Someone else's edit is in the row. Open it only when this page has
	// nothing of its own to lose: what it would write is what it last loaded
	// or saved, or its project is unchanged since its last save.
	const nothingNew = (!!outgoing && outgoing === held) || input.hasUnsavedChanges === false;
	return nothingNew ? "load-newer" : "conflict";
}

/** What a page that looked at the row (on becoming visible) should do about it. */
export function decideOnNewerRow(input: {
	serverUpdatedAt: string | null | undefined;
	serverFingerprint: string;
	synced: SyncedTemplate | null;
	hasUnsavedChanges: boolean;
}): "current" | "adopt-version" | "load-newer" | "conflict" {
	const held = input.synced;
	if (!held || !input.serverUpdatedAt) return "current";
	if (new Date(input.serverUpdatedAt).getTime() === new Date(held.updatedAt).getTime()) return "current";
	// Without a fingerprint to compare, do not guess that someone's work is at stake.
	if (!held.fingerprint || !input.serverFingerprint) return "current";
	if (held.fingerprint === input.serverFingerprint) return "adopt-version";
	return input.hasUnsavedChanges ? "conflict" : "load-newer";
}

/**
 * Where editor_save_template writes. An explicit id wins; `asNew` always makes a
 * row; otherwise the project goes back onto the template it was opened from or
 * first saved to. A project never saved (a fresh editor_begin) has no such
 * template and makes a row. Every save without a templateId used to make one,
 * and each new row added a group to the pipeline: three saves, three drafts.
 * A template kept only in this browser (`local_…`) has no row to write, so a
 * project opened from one makes a row on its first save, as before.
 */
export function resolveMcpSaveTarget(input: {
	explicitId?: string | null;
	asNew?: boolean;
	boundTemplateId?: string | null;
}): { templateId: string | undefined; inferred: boolean } {
	const explicit = input.explicitId?.trim();
	if (explicit) return { templateId: explicit, inferred: false };
	if (input.asNew) return { templateId: undefined, inferred: false };
	const bound = input.boundTemplateId?.trim();
	return bound && !isLocalTemplateId(bound)
		? { templateId: bound, inferred: true }
		: { templateId: undefined, inferred: false };
}

export const MCP_TEMPLATE_CHANGED_MESSAGE =
	"This template was saved elsewhere (the user's editor or another session) after this session loaded it. editor_open { templateId } to load the newer version and redo your edits, editor_save_template { asNew: true } to keep both, or { templateId, force: true } to overwrite.";

/** The refusal an agent reads, naming when the save that won was made when the route said. */
export function mcpTemplateChangedMessage(currentUpdatedAt?: string | null): string {
	if (!currentUpdatedAt) return MCP_TEMPLATE_CHANGED_MESSAGE;
	return MCP_TEMPLATE_CHANGED_MESSAGE.replace(
		"after this session loaded it.",
		`at ${currentUpdatedAt}, after this session loaded it; that save is kept and nothing was overwritten.`,
	);
}

/** A change that is meant for one Merge Data row. A guest's rows have no templates of their own. */
const forThisRowAlone = (account: boolean) =>
	account ? ["For this row alone: pipeline_fork_row gives the row its own template; open that one (editor_open) and make the change there."] : [];

/** What an agent reads when it saves while a Merge Data row is shown in the template's place. */
export function mcpRowShownMessage(account: boolean): string {
	return [
		"Nothing was saved: a Merge Data row is shown on this template, and a save would write that row's texts and files, and what was changed for it, into every row's video.",
		...forThisRowAlone(account),
		"For every row: editor_preview_merge_row { off: true } takes the row off, then save again.",
	].join(" ");
}

/** What an agent reads when it takes a row off under which something was changed: by the agent, or by the person in the same editor. */
export function mcpRowChangedMessage(account: boolean): string {
	return [
		"The row is still shown: something was changed since it came onto the template, and without the row that counts for every row. Only words or a file put into a clip the row fills go with the row; the answer then names them. Ask the person which they mean, unless every such change is yours.",
		...forThisRowAlone(account),
		"For every row: editor_preview_merge_row { off: true, forEveryRow: true }.",
	].join(" ");
}

/**
 * After a refused save: read the row, and when its edit is still the one this
 * page last loaded or saved, return the row's version to save onto. Null when
 * the edit differs (or cannot be read): that is a real conflict.
 */
export async function versionIfOnlyRowFieldsChanged(input: {
	templatesApiBase: string;
	templatesApiQuery?: string | null;
	templateId: string;
	fetchImpl?: typeof fetch;
}): Promise<string | null> {
	const held = syncedTemplate(input.templateId);
	if (!held?.fingerprint) return null;
	const qs = input.templatesApiQuery ? `?${input.templatesApiQuery}` : "";
	try {
		const res = await (input.fetchImpl ?? fetch)(
			`${input.templatesApiBase}/${encodeURIComponent(input.templateId)}${qs}`,
			{ credentials: "include" },
		);
		if (!res.ok) return null;
		const row = (await res.json()) as { edit?: unknown; updated_at?: unknown };
		if (typeof row.updated_at !== "string" || !row.updated_at) return null;
		return editFingerprint(row.edit) === held.fingerprint ? row.updated_at : null;
	} catch {
		return null;
	}
}

/** Thrown by the editor's save when it stopped at a newer version; the banner says the rest. */
export class TemplateConflictError extends Error {
	/** `open`: it is the template in the editor, and the banner there asks what to do. */
	constructor(
		name: string,
		readonly open = true,
	) {
		super(
			`A newer version of “${name}” was saved somewhere else. ${open ? "Choose what to do in the banner at the top; nothing" : "Nothing"} was overwritten.`,
		);
		this.name = "TemplateConflictError";
	}
}

/**
 * What to tell the person when a save failed. The editor showed only "Save
 * failed", with the cause in the console, so nobody could tell a signed-out
 * session from a dropped connection.
 */
export function saveFailureReason(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err ?? "");
	if (err instanceof TemplateConflictError) return message;
	if (/\b401\b/.test(message)) {
		return "Save failed: you are signed out. Sign in again (another tab is fine), then save.";
	}
	if (/\b403\b/.test(message)) return "Save failed: this account cannot change this template.";
	if (/\b404\b/.test(message)) {
		return "Save failed: this template no longer exists (it may have been deleted elsewhere). Your changes are still in this tab.";
	}
	if (/\b413\b/.test(message)) return "Save failed: the project is too large to save in one piece.";
	if (/failed to fetch|networkerror|load failed/i.test(message)) {
		return "Save failed: no connection to the server. Your changes are still in this tab; it will try again.";
	}
	if (/^Refused to save:/.test(message)) {
		return "Save paused: the editor was still switching templates. It will save on the next try.";
	}
	if (!message) return "Save failed";
	return /^save failed/i.test(message) ? message : `Save failed: ${message}`;
}

/**
 * What editor_state says about saving: the template this project lives on and
 * the version held, and whether it has edits that exist only in this session.
 * An idle session is saved and reloaded, and a realm that dies takes its unsaved
 * edits with it, so an agent should be able to see which it holds.
 */
export function savedStateFields(input: {
	templateId: string | null;
	savedVersion: string | null;
	unsavedEdits: boolean;
}): {
	templateId?: string;
	savedVersion?: string | null;
	unsavedEdits: boolean;
	unsavedNote?: string;
} {
	const where = input.templateId
		? { templateId: input.templateId, savedVersion: input.savedVersion }
		: {};
	if (!input.unsavedEdits) return { ...where, unsavedEdits: false };
	return {
		...where,
		unsavedEdits: true,
		unsavedNote: input.templateId
			? "Edits since the last save exist only in this session. It saves itself after about a minute idle; call editor_save_template to checkpoint now."
			: "This project has never been saved and exists only in this session. Call editor_save_template to keep it.",
	};
}
