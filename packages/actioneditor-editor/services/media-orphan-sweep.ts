/**
 * packages/actioneditor-editor/services/media-orphan-sweep.ts — Collecting IndexedDB
 * media blobs that nothing can reach any more.
 *
 * Undoing an import deliberately leaves the blob in IndexedDB: the library entry
 * goes away but redo has to be able to put the same media back without asking
 * the user to re-pick the file, and re-decoding a 2GB clip to satisfy Ctrl+Shift+Z
 * would be absurd. So an undone import is *reachable* — through the redo stack —
 * not orphaned.
 *
 * It becomes orphaned the moment that redo entry disappears, which happens all
 * the time and always silently: the history cap trims the oldest entries, a new
 * edit after an undo clears the redo stack, and loading a project resets both
 * stacks. After that the blob is unreferenced, invisible, and permanent — the
 * user's disk fills with footage from imports they cancelled.
 *
 * This sweep closes that loop by computing reachability rather than guessing:
 * a blob survives if the library still lists it, or if some history entry could
 * bring it back. Everything else goes.
 *
 * Reachability is computed from the caller's own state, so the sweep never has
 * to know about the store; that is also what makes it testable without a browser.
 */

import type { MediaRecord } from "@actioneditor/core";
import { HeldState } from "../stores/engine-history";

export interface OrphanSweepInput {
	/** Media the project currently lists. */
	liveMediaIds: Iterable<string>;
	/** Media that undo or redo could put back. Blobs here must be kept. */
	recoverableMediaIds: Iterable<string>;
	/** IndexedDB records for this project. */
	records: Pick<MediaRecord, "id" | "blob">[];
}

export interface OrphanSweepPlan {
	/** Record ids that nothing references. */
	orphanIds: string[];
	/** Bytes those records occupy, for a log line worth reading. */
	orphanBytes: number;
	/** How many records were examined. */
	examined: number;
}

/**
 * Which stored blobs are unreachable. Pure: callers decide whether to act on it,
 * which is what makes a dry run a real option rather than a second code path.
 */
export function planOrphanSweep(input: OrphanSweepInput): OrphanSweepPlan {
	const keep = new Set<string>(input.liveMediaIds);
	for (const id of input.recoverableMediaIds) keep.add(id);

	const orphans = input.records.filter((r) => !keep.has(r.id));
	return {
		orphanIds: orphans.map((r) => r.id),
		orphanBytes: orphans.reduce((sum, r) => sum + (r.blob?.size ?? 0), 0),
		examined: input.records.length,
	};
}

/**
 * Every media id any history entry mentions, in either direction.
 *
 * Deliberately generous: an entry whose params merely *reference* a media id
 * keeps that blob alive. A false keep costs disk until the next sweep; a false
 * delete costs the user their footage and breaks redo. Only one of those is
 * recoverable, so the bias goes toward keeping.
 */
export function collectRecoverableMediaIds(
	entries: Iterable<{ params?: unknown }>,
): Set<string> {
	const ids = new Set<string>();
	const walk = (value: unknown, depth: number): void => {
		if (depth > 6 || value == null) return;
		if (Array.isArray(value)) {
			for (const item of value) walk(item, depth + 1);
			return;
		}
		if (typeof value !== "object") return;
		for (const [key, child] of Object.entries(
			value as Record<string, unknown>,
		)) {
			if (key === "mediaId" && typeof child === "string") ids.add(child);
			else if (key === "id" && typeof child === "string") {
				// `media/import` carries the whole MediaItem, whose own `id` is the
				// blob key. Blobs are keyed by media id, so an unrelated id in the
				// set is harmless — it just won't match a record.
				ids.add(child);
			} else walk(child, depth + 1);
		}
	};
	for (const entry of entries) walk(entry.params, 0);
	return ids;
}

/**
 * Every `contentMediaId` mentioned anywhere in `value`.
 *
 * Photo layer pixels are blobs the library never lists, and a retouch undo has
 * to restore the pixels from *before* the stroke — which no live layer points at
 * any more. Those ids only exist inside engine history snapshots, nested a
 * couple of wrappers deep, so the sweep has to walk for them or it collects
 * exactly the state undo was about to restore.
 */
export function photoContentIdsIn(value: unknown, depth = 0): string[] {
	if (depth > 8 || value == null || typeof value !== "object") return [];
	// A large state is held as its text.
	if (value instanceof HeldState) return photoContentIdsIn(JSON.parse(value.json), depth + 1);
	if (Array.isArray(value)) {
		return value.flatMap((item) => photoContentIdsIn(item, depth + 1));
	}
	const ids: string[] = [];
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		if (key === "contentMediaId" && typeof child === "string") ids.push(child);
		else ids.push(...photoContentIdsIn(child, depth + 1));
	}
	return ids;
}
