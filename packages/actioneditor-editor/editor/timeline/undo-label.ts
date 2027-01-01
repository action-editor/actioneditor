/**
 * Names for history steps, for what the timeline says aloud:
 * "Undone: Move clip" instead of a bare
 * "Undone", and the summary of an assistant's edits (remote-edits.ts). The
 * step is read from the History panel's list, so the name is the panel's own.
 */
import { libraryTextText, pageLocale, translateKnownEnglish } from "@/lib/i18n/page-text";
import type { HistoryTimelineEntry } from "../../stores/history-order";

/**
 * What a step of several changes is named after: the first of them, but not the
 * new row that it needed ("Create text clip" and not "Add track").
 */
function named(entries: readonly HistoryTimelineEntry[], entry: HistoryTimelineEntry): HistoryTimelineEntry {
	if (!entry.groupId) return entry;
	return entries.find((e) => e.groupId === entry.groupId && e.kind !== "track/add") ?? entry;
}

/**
 * The entry that names what the next undo (the newest applied one) or redo (the
 * oldest undone one) acts on. Undo and redo walk the list in index order, groups
 * included.
 */
export function nextHistoryStep(
	entries: readonly HistoryTimelineEntry[],
	direction: "undo" | "redo",
): HistoryTimelineEntry | null {
	const undone = entries.filter((e) => !e.applied && e.source !== "lineage").sort((a, b) => a.index - b.index);
	const step = direction === "undo" ? entries.find((e) => e.isCurrent) : undone[0];
	return step ? named(entries, step) : null;
}

/**
 * Timeline actions with a name in every language, under
 * `libraryText.historySteps`. Other steps keep the History panel's label.
 */
const ACTION_KEYS: Record<string, string> = {
	"clip/add": "clipAdd",
	"clip/remove": "clipRemove",
	"clip/move": "clipMove",
	"clip/trim": "clipTrim",
	"clip/split": "clipSplit",
	"clip/rippleDelete": "rippleDelete",
	"clip/setTrackContents": "rippleDelete",
	"clip/duplicate": "clipDuplicate",
	"track/add": "trackAdd",
	"track/remove": "trackRemove",
	"track/rename": "trackRename",
	"keyframe/add": "keyframeAdd",
	"keyframe/remove": "keyframeRemove",
	"transform/update": "transform",
	"subtitle/add": "captionAdd",
	"subtitle/remove": "captionRemove",
};

/** The message key for a step, or null when the panel's label is used. */
export function historyStepKey(entry: Pick<HistoryTimelineEntry, "source" | "kind" | "groupLabel">): string | null {
	if (entry.groupLabel || entry.source !== "action") return null;
	return ACTION_KEYS[entry.kind] ?? null;
}

/** A step's name in the page's language, as the History panel shows it. */
export function historyStepName(
	entry: Pick<HistoryTimelineEntry, "source" | "kind" | "groupLabel" | "description">,
): string {
	const key = historyStepKey(entry);
	if (key) return libraryTextText(`historySteps.${key}`);
	if (entry.groupLabel) return entry.groupLabel;
	// describeClipHistoryEntry stays English (the MCP's editor_history reads it).
	return entry.source === "clip"
		? translateKnownEnglish("libraryText", "historyLabels", entry.description)
		: entry.description;
}

/** Steps named in the summary; the rest are counted. */
const NAMED = 3;

/**
 * The changes a job made: the History panel's rows recorded since it started,
 * one per group, so each is what one undo takes back ("Add 3 clips" is one
 * change, and so is what one call of a tool did: services/undo-step.ts).
 */
export function stepsSince(entries: readonly HistoryTimelineEntry[], since: number): HistoryTimelineEntry[] {
	const seen = new Set<string>();
	const out: HistoryTimelineEntry[] = [];
	for (const e of entries) {
		if (!e.applied || e.source === "lineage" || e.timestamp < since) continue;
		if (e.groupId) {
			if (seen.has(e.groupId)) continue;
			seen.add(e.groupId);
		}
		out.push(named(entries, e));
	}
	return out;
}

/** The summary line for these step names, or null for none. */
export function summaryText(stepNames: readonly string[], locale: string = pageLocale()): string | null {
	if (stepNames.length === 0) return null;
	const unique = [...new Set(stepNames)];
	const shown = unique.slice(0, NAMED);
	const rest = unique.length - shown.length;
	const items = rest > 0 ? [...shown, libraryTextText("timelineSummary.more", { count: rest })] : shown;
	const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(items);
	return libraryTextText("timelineSummary.changes", { count: stepNames.length, list });
}
