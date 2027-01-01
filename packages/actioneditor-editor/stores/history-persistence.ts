/**
 * history-persistence.ts — Serialize/deserialize ClipHistoryEntry[]
 * to/from the EDIT_HISTORY merge field for cross-session persistence.
 */

import { historyTimeAfter } from "@actioneditor/core";
import { HeldState } from "./engine-history";
import type { ClipHistoryEntry } from "./project/types";

/** Merge field key used to store serialized edit history. */
export const EDIT_HISTORY_MERGE_KEY = "EDIT_HISTORY";

/**
 * Maximum number of history entries persisted to the merge field.
 *
 * High enough that the byte budget below decides for ordinary editing: a mixed
 * session's step averages 3.2–3.6 KB, so 256 KB holds 69–81 of them. Only a run
 * of small steps (text edits at ~1.5 KB) reaches this count first. It was 50,
 * which bound first in every session measured.
 */
export const MAX_PERSISTED_HISTORY_ENTRIES = 120;

/**
 * Byte budget for the serialized history.
 *
 * An entry count alone is not enough: entries are not uniformly sized. A mask
 * entry carries the clip's whole mask list twice (before and after), and a
 * freehand path holds up to 300 points, so 120 mask entries would measure
 * ~4 MB — far more with several masks per clip. This field is embedded in the
 * ShotStack edit JSON that every save writes, so an unbounded history can bloat
 * or break the save. History is a convenience; the project itself is what must
 * persist.
 */
export const MAX_PERSISTED_HISTORY_BYTES = 256 * 1024;

/**
 * Byte budget for a single entry.
 *
 * The engine-state entries (particles, adjustment layers, compound clips, and
 * especially motion tracking, which can hold a keyframe per frame per track)
 * carry a whole engine's state on each side. One of those can be larger than the
 * entire history budget, and without a per-entry cap it would evict every other
 * entry on its way to fitting — trading forty useful undo steps for one.
 *
 * An entry over the cap is dropped from the *persisted* history only. It stays on
 * the in-session stack and is undoable until the tab closes.
 *
 * A quarter of the total budget: high enough that the largest ordinary entry
 * still persists (a 300-point freehand mask, held twice, is ~33 KB), low enough
 * that no single entry can evict the whole history.
 */
export const MAX_PERSISTED_ENTRY_BYTES = 64 * 1024;

/**
 * What the caps left out of the last history serialized: steps that stay
 * undoable in the session that has them but are not in the saved template.
 */
export interface HistoryTrim {
	/** Steps written. */
	kept: number;
	/** Single steps over {@link MAX_PERSISTED_ENTRY_BYTES}, by type. */
	oversized: string[];
	/** The oldest steps past {@link MAX_PERSISTED_HISTORY_ENTRIES}. */
	overCount: number;
	/** The oldest steps dropped next, to stay under {@link MAX_PERSISTED_HISTORY_BYTES}, and the rest of a group cut into. */
	overBytes: number;
	/** The JSON's length. */
	bytes: number;
}

let lastTrim: HistoryTrim = { kept: 0, oversized: [], overCount: 0, overBytes: 0, bytes: 2 };

/** What the caps left out of the history the last save serialized (serializeHistory). */
export function lastHistoryTrim(): HistoryTrim {
	return lastTrim;
}

/** One line for a save's log, or null when nothing was left out. */
export function historyTrimNote(trim: HistoryTrim): string | null {
	const parts: string[] = [];
	if (trim.overCount > 0) parts.push(`${trim.overCount} oldest past the ${MAX_PERSISTED_HISTORY_ENTRIES}-step cap`);
	if (trim.overBytes > 0) parts.push(`${trim.overBytes} more oldest to stay under ${MAX_PERSISTED_HISTORY_BYTES} bytes`);
	if (trim.oversized.length > 0) {
		parts.push(
			`${trim.oversized.length} over ${MAX_PERSISTED_ENTRY_BYTES} bytes each (${Array.from(new Set(trim.oversized)).join(", ")})`,
		);
	}
	if (parts.length === 0) return null;
	return `The saved edit history keeps ${trim.kept} steps (${trim.bytes} bytes) and leaves out ${parts.join("; ")}. Those stay undoable in this session until it closes, but are not saved with the template.`;
}

/**
 * Serialize the clipUndoStack to a JSON string suitable for storage in a merge
 * field. Keeps the most recent entries within the entry cap,
 * {@link MAX_PERSISTED_ENTRY_BYTES} per entry and
 * {@link MAX_PERSISTED_HISTORY_BYTES} in total, dropping oldest first, and with
 * an entry of a group the rest of it. What it left out is kept for the save to
 * report (lastHistoryTrim, historyTrimNote): the editor serializes on every
 * change of its undo stack, not only to save.
 */
export function serializeHistory(stack: ClipHistoryEntry[]): string {
	try {
		const oversized: string[] = [];
		const persistable: ClipHistoryEntry[] = [];
		// Each entry's length, measured once. The array's JSON is these joined by
		// commas inside brackets, so the budget below is found without serializing
		// the history again for every entry it drops (with 120 entries of up to
		// 64 KB, that was hundreds of MB of JSON on each 2 s sync).
		const sizes: number[] = [];
		for (const entry of stack) {
			let bytes: number;
			try {
				// Far over the cap: not worth reading through on every change of the stack.
				if (entry.beforeSnapshot instanceof HeldState || entry.afterSnapshot instanceof HeldState) throw new Error("too large");
				const text = JSON.stringify(entry);
				// An entry with no JSON of its own is `null` in the array.
				bytes = text === undefined ? 4 : text.length;
			} catch {
				// Unserializable (a cycle, a Blob), or held as text for its size.
				bytes = Number.POSITIVE_INFINITY;
			}
			if (bytes <= MAX_PERSISTED_ENTRY_BYTES) {
				persistable.push(entry);
				sizes.push(bytes);
			} else {
				oversized.push(entry.type);
			}
		}

		// Oldest entries are the least useful, so they are the first to go: the
		// newest run within the entry cap whose JSON fits the byte budget.
		const window = Math.min(persistable.length, MAX_PERSISTED_HISTORY_ENTRIES);
		let kept = 0;
		let length = 2; // "[]"
		while (kept < window) {
			const next = length + sizes[sizes.length - 1 - kept] + (kept > 0 ? 1 : 0);
			if (next > MAX_PERSISTED_HISTORY_BYTES) break;
			length = next;
			kept++;
		}
		const newest = persistable.slice(persistable.length - kept);

		// The entries of one group undo as one, so they are saved all or not at all. Half
		// of a Look change undone after a reopen left the graphics in two Looks.
		const saved = new Set(newest);
		const cut = new Set(stack.flatMap((e) => (e.groupId && !saved.has(e) ? [e.groupId] : [])));
		const whole = newest.filter((e) => !e.groupId || !cut.has(e.groupId));
		const json = JSON.stringify(whole);

		lastTrim = {
			kept: whole.length,
			oversized,
			overCount: persistable.length - window,
			overBytes: window - whole.length,
			bytes: json.length,
		};
		return json;
	} catch (err) {
		console.warn("[HistoryPersistence] Failed to serialize history:", err);
		lastTrim = { kept: 0, oversized: [], overCount: 0, overBytes: 0, bytes: 2 };
		return "[]";
	}
}

// ─── A save over a row that moved on, and the steps it keeps ────────────────
//
// Every save writes its session's undo stack as the template's EDIT_HISTORY.
// A save checked against the version its page holds cannot drop a step another
// session saved: the row it writes over is the one that page loaded or last
// saved, whose steps its stack holds (each load puts them back,
// restoreEditHistory). A save over a row that moved on can: the banner's "Keep
// mine", editor_save_template's force, a save that names no version. So the
// template route merges every save of an edit (lib/editor/template-routes.ts):
// every step in the row the saver never had is kept, marked superseded, since
// the project written is the saver's and does not hold that step's effect.
// A superseded step is a record: no session has it, so every later save's merge
// keeps it, and no load puts it on an undo stack, where undoing it would apply
// its before-state to a project that never had its after-state.

/** The mark on a step kept from a row a save went over. */
export const SUPERSEDED_HISTORY_FIELD = "superseded";

export function isSupersededEntry(entry: unknown): boolean {
	return !!entry && typeof entry === "object" && (entry as Record<string, unknown>)[SUPERSEDED_HISTORY_FIELD] === true;
}

/**
 * A step's identity across saves and loads: the same step read back from a
 * template keys the same. Read off the stored entry, so a step written before
 * entries carried a timestamp keys the same on every read.
 */
export function historyEntryKey(entry: unknown): string {
	const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
	const at = typeof e.timestamp === "number" && Number.isFinite(e.timestamp) ? String(e.timestamp) : "";
	return `${at}|${String(e.type ?? "")}|${String(e.action ?? "")}|${String(e.clipId ?? "")}`;
}

function historyField(edit: unknown): { find: string; replace?: unknown } | undefined {
	const merge = edit && typeof edit === "object" ? (edit as { merge?: unknown }).merge : undefined;
	if (!Array.isArray(merge)) return undefined;
	return merge.find(
		(m): m is { find: string; replace?: unknown } =>
			!!m && typeof m === "object" && typeof (m as { find?: unknown }).find === "string" &&
			(m as { find: string }).find.toUpperCase() === EDIT_HISTORY_MERGE_KEY,
	);
}

/** The steps stored in a ShotStack edit's EDIT_HISTORY merge field, as stored ([] when none). */
export function editHistoryEntries(edit: unknown): Record<string, unknown>[] {
	const replace = historyField(edit)?.replace;
	if (typeof replace !== "string" || !replace.trim()) return [];
	try {
		const parsed: unknown = JSON.parse(replace);
		return Array.isArray(parsed)
			? parsed.filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e))
			: [];
	} catch {
		return [];
	}
}

/** The edit with its EDIT_HISTORY merge field set to `json` (added when it has none). */
export function withEditHistoryJson<T>(edit: T, json: string): T {
	const source = (edit && typeof edit === "object" ? edit : {}) as Record<string, unknown>;
	const field = historyField(source);
	const merge: unknown[] = Array.isArray(source.merge) ? source.merge : [];
	const next = field
		? merge.map((m) => (m === field ? { ...field, replace: json } : m))
		: [...merge, { find: EDIT_HISTORY_MERGE_KEY, replace: json }];
	return { ...source, merge: next } as T;
}

function entryTime(entry: Record<string, unknown>): number {
	return hasTime(entry) ? (entry.timestamp as number) : Number.NEGATIVE_INFINITY;
}

/** Two runs of steps as one, by time; each keeps its own order (a tie goes to `a`). */
function mergeByTime<T extends Record<string, unknown>>(a: readonly T[], b: readonly T[]): T[] {
	const out: T[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) out.push(entryTime(b[j]) < entryTime(a[i]) ? b[j++] : a[i++]);
	return out.concat(a.slice(i), b.slice(j));
}

/** The keys of the steps an edit's history holds that a session can have had: all but the superseded. */
export function historyBaseKeys(edit: unknown): string[] {
	return editHistoryEntries(edit)
		.filter((entry) => !isSupersededEntry(entry))
		.map(historyEntryKey);
}

/**
 * The EDIT_HISTORY a save writes over the row as it is now: the saver's own
 * steps, plus every step in the row the saver never had, marked superseded,
 * in time order and capped as every save is. A step the saver had and does
 * not write (undone, or past the cap) stays out.
 *
 * Which steps the saver had: `base`, the keys of the steps in the row it last
 * loaded or saved (historyBaseKeys), when it says. Without one, a save checked
 * against the version the saver holds had every step in that row but the
 * superseded (its load put them back), and a save over whatever the row holds
 * had none: every step in the row it does not write is kept, so a step it
 * undid stays as a superseded record rather than being lost or undoable.
 *
 * An edit with no EDIT_HISTORY field at all writes no history, whatever base or
 * version it names: a page built before saves wrote the field again (every save
 * dropped it from 2026-08-24), or a writer that rebuilt the edit. It had none
 * of the row's steps, so every one is kept. Checked as the others are, a tab
 * left open on such a build would wipe the steps that newer tabs save.
 *
 * Null when the row holds no step the saver never had: the save goes as sent.
 * `kept`: the row's steps kept; `superseded`: those of them marked just now.
 */
export function mergeHistoryOverRow(input: {
	/** The edit the saver sends. */
	outgoing: unknown;
	/** The row's edit now (or anything with its `merge` list). */
	row: unknown;
	base: readonly string[] | null;
	/** The save names the version the row is at. */
	versionChecked: boolean;
}): { json: string; kept: number; superseded: number; trim: HistoryTrim } | null {
	const outgoing = editHistoryEntries(input.outgoing);
	const had = new Set(outgoing.map(historyEntryKey));
	if (historyField(input.outgoing)) {
		for (const key of input.base ?? (input.versionChecked ? historyBaseKeys(input.row) : [])) had.add(key);
	}
	const kept = editHistoryEntries(input.row).filter((entry) => !had.has(historyEntryKey(entry)));
	if (kept.length === 0) return null;
	const marked = kept.map((entry) => (isSupersededEntry(entry) ? entry : { ...entry, [SUPERSEDED_HISTORY_FIELD]: true }));
	const json = serializeHistory(mergeByTime(outgoing, marked) as unknown as ClipHistoryEntry[]);
	return {
		json,
		kept: kept.length,
		superseded: kept.filter((entry) => !isSupersededEntry(entry)).length,
		trim: lastHistoryTrim(),
	};
}

// ─── Putting the saved steps back on a load ──────────────────────────────────

/** The EDIT_HISTORY merge field's JSON in a ShotStack edit or the metadata store's copy of one. */
export function savedHistoryJson(source: unknown): string | undefined {
	const replace = historyField(source)?.replace;
	return typeof replace === "string" ? replace : undefined;
}

function hasTime(entry: unknown): boolean {
	const at = (entry as { timestamp?: unknown } | null)?.timestamp;
	return typeof at === "number" && Number.isFinite(at);
}

/** A step's identity without its time: a step stored before steps carried one is stamped anew on every read. */
function untimedKey(entry: unknown): string {
	const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
	return `~|${String(e.type ?? "")}|${String(e.action ?? "")}|${String(e.clipId ?? "")}`;
}

/**
 * Put the steps saved with the template just loaded back under the undo stack.
 * Every loader calls it in the same step as its loadProject (which empties the
 * stack), before anything can save: every save writes the stack as the
 * template's history, so a save made before they were back kept only the steps
 * made since. Steps recorded since the load stay on top. A step already on the
 * undo or redo stack is not put back again, so a second call for the same load
 * (a caller after the loader) changes nothing and a step undone since stays
 * undone. A superseded step is not put back (see above). Not an edit: autosave
 * hashes the project, not its undo stack. Returns how many steps came back.
 */
export function restoreEditHistory(
	state: {
		clipUndoStack: ClipHistoryEntry[];
		clipRedoStack?: ClipHistoryEntry[];
		setClipUndoStack: (stack: ClipHistoryEntry[]) => void;
	},
	savedJson: string | null | undefined,
): number {
	const stored = storedEntries(savedJson);
	if (stored.length === 0) return 0;
	const entries = asEntries(stored);
	const have = new Set<string>();
	for (const entry of [...state.clipUndoStack, ...(state.clipRedoStack ?? [])]) {
		have.add(historyEntryKey(entry));
		have.add(untimedKey(entry));
	}
	const back = entries.filter((_, i) => {
		const as = stored[i];
		return !isSupersededEntry(as) && !have.has(hasTime(as) ? historyEntryKey(as) : untimedKey(as));
	});
	if (back.length === 0) return 0;
	// Before the stack is set: what listens to it may record a step.
	for (const entry of back) historyTimeAfter(entry.timestamp);
	state.setClipUndoStack([...back, ...state.clipUndoStack]);
	return back.length;
}

/** The stored steps an undo stack can take, as stored: each with a type, an action, a clip id and its data. */
function storedEntries(json: string | undefined | null): Record<string, unknown>[] {
	if (!json || json.trim() === "") return [];
	try {
		const parsed = JSON.parse(json);
		if (!Array.isArray(parsed)) return [];
		// Basic validation: each entry must have type, action, clipId and its data.
		// A property change's data may be its before-snapshot alone: its `clipData`
		// is a copy of that snapshot (asEntries puts it back), so a later build can
		// stop writing the copy once every page reading saved history runs this one.
		return parsed.filter(
			(e: any) =>
				e &&
				typeof e.type === "string" &&
				typeof e.action === "string" &&
				typeof e.clipId === "string" &&
				(e.clipData != null || (e.action === "property-change" && e.beforeSnapshot !== undefined)),
		);
	} catch (err) {
		console.warn("[HistoryPersistence] Failed to deserialize history:", err);
		return [];
	}
}

function asEntries(valid: Record<string, unknown>[]): ClipHistoryEntry[] {
	// Undo compares timestamps across two stacks, so an entry without one is
	// unreachable and sorts nowhere. Histories written before entries carried a
	// timestamp still deserialize; they are stamped just before load, in array
	// order, which is both their true relative order and correctly older than
	// anything the current session will record.
	const now = Date.now();
	return valid.map((e, i) => ({
		...e,
		// A property change stored without its copy of the before-snapshot gets it
		// back, the same object as the store makes it (see storedEntries).
		...(e.clipData == null ? { clipData: e.beforeSnapshot } : {}),
		timestamp: hasTime(e) ? e.timestamp : now - (valid.length - i),
	})) as unknown as ClipHistoryEntry[];
}

/**
 * Deserialize a JSON string from the EDIT_HISTORY merge field back
 * into ClipHistoryEntry[]. Returns empty array on any parse failure.
 */
export function deserializeHistory(json: string | undefined | null): ClipHistoryEntry[] {
	return asEntries(storedEntries(json));
}
