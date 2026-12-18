/**
 * What a saved template holds for one title, SVG or shape outside its engine,
 * taken out when the clip is deleted and put back when the delete is undone.
 *
 * The template writer emits these clips from their `_shotstack` side-band
 * records (`textClipData`, `svgClipData`, `shapeClipData`), never from the
 * engines. A delete in the web editor took the clip out of its engine and left
 * the record, so the next save wrote the clip again and it was back on the next
 * open. The clip's entries in the extension blob (`__OPENREEL_EXT__`: styling,
 * text and emphasis animations, SVG animations) go with it too.
 *
 * Pure functions over the project: the store's delete, undo and redo actions
 * call them and keep what was taken on the history entry.
 */

import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";

const RECORD_MAPS = ["textClipData", "svgClipData", "shapeClipData"] as const;
type RecordMap = (typeof RECORD_MAPS)[number];

/** The extension-blob buckets that are keyed by clip id and hold a title's, SVG's or shape's data. */
const EXT_BUCKETS = ["clips", "textAnimations", "emphasisAnimations", "svgAnimations"] as const;
type ExtBucket = (typeof EXT_BUCKETS)[number];

/** One clip's side-band record(s) and extension-blob entries. */
export interface EngineClipSideband {
	records?: Partial<Record<RecordMap, Record<string, unknown>>>;
	/**
	 * Where each record stood in its map. The writer emits a track's clips in
	 * that order, so a record put back at the end reordered the saved track.
	 */
	order?: Partial<Record<RecordMap, number>>;
	ext?: Partial<Record<ExtBucket, unknown>>;
}

/** `map` with `clipId` set to `value` at position `at` (the end when unknown or past it). */
function insertAt(
	map: Record<string, unknown>,
	clipId: string,
	value: unknown,
	at: number | undefined,
): Record<string, unknown> {
	const entries = Object.entries(map).filter(([k]) => k !== clipId);
	const i = typeof at === "number" && at >= 0 && at <= entries.length ? at : entries.length;
	entries.splice(i, 0, [clipId, value]);
	return Object.fromEntries(entries);
}

type MergeEntry = { find: string; replace: string };
type Shot = Record<string, unknown> & { merge?: MergeEntry[] };

function readBlob(replace: unknown): Record<string, unknown> | null {
	if (typeof replace !== "string" || !replace) return null;
	try {
		const parsed = JSON.parse(replace) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/**
 * `project` without `clipId`'s side-band records and extension-blob entries, and
 * what was taken. `taken` is undefined when the project held nothing for it.
 */
export function takeEngineClipSideband<P>(
	project: P,
	clipId: string,
): { project: P; taken?: EngineClipSideband } {
	const p = project as unknown as Record<string, unknown>;
	const shot = p._shotstack as Shot | undefined;
	if (!shot) return { project };

	const next: Shot = { ...shot };
	const records: NonNullable<EngineClipSideband["records"]> = {};
	const order: NonNullable<EngineClipSideband["order"]> = {};
	for (const key of RECORD_MAPS) {
		const map = shot[key] as Record<string, Record<string, unknown>> | undefined;
		if (!map || !(clipId in map)) continue;
		const { [clipId]: record, ...rest } = map;
		records[key] = record;
		order[key] = Object.keys(map).indexOf(clipId);
		next[key] = rest;
	}

	const ext: NonNullable<EngineClipSideband["ext"]> = {};
	const merge = shot.merge;
	const at = Array.isArray(merge) ? merge.findIndex((m) => m?.find === OPENREEL_EXT_MERGE_KEY) : -1;
	// The blob can run to megabytes and a ripple deletes clip after clip: read
	// it only when it names this clip at all.
	const named = at >= 0 && merge && String(merge[at].replace ?? "").includes(JSON.stringify(clipId));
	const blob = named && merge ? readBlob(merge[at].replace) : null;
	if (blob && merge) {
		for (const bucket of EXT_BUCKETS) {
			const entries = blob[bucket] as Record<string, unknown> | undefined;
			if (!entries || typeof entries !== "object" || !(clipId in entries)) continue;
			const { [clipId]: entry, ...rest } = entries;
			ext[bucket] = entry;
			blob[bucket] = rest;
		}
		if (Object.keys(ext).length > 0) {
			next.merge = merge.map((m, i) => (i === at ? { ...m, replace: JSON.stringify(blob) } : m));
		}
	}

	const hasRecords = Object.keys(records).length > 0;
	const hasExt = Object.keys(ext).length > 0;
	if (!hasRecords && !hasExt) return { project };
	return {
		project: { ...p, _shotstack: next } as unknown as P,
		taken: { ...(hasRecords ? { records, order } : {}), ...(hasExt ? { ext } : {}) },
	};
}

/**
 * `project` with what {@link takeEngineClipSideband} took for `clipId` put back,
 * on `opts.trackId` when the clip comes back on another track (a redo whose
 * track had to be made again): the writer emits a record only on its own track.
 */
export function putEngineClipSideband<P>(
	project: P,
	clipId: string,
	taken: EngineClipSideband | undefined,
	opts: { trackId?: string } = {},
): P {
	if (!taken || (!taken.records && !taken.ext)) return project;
	const p = project as unknown as Record<string, unknown>;
	const next: Shot = { ...((p._shotstack as Shot | undefined) ?? {}) };

	for (const [key, record] of Object.entries(taken.records ?? {})) {
		const placed = opts.trackId ? { ...record, trackId: opts.trackId } : record;
		const map = (next[key] as Record<string, unknown> | undefined) ?? {};
		next[key] = insertAt(map, clipId, placed, taken.order?.[key as RecordMap]);
	}

	const ext = Object.entries(taken.ext ?? {});
	if (ext.length > 0) {
		const merge = Array.isArray(next.merge) ? next.merge : [];
		const at = merge.findIndex((m) => m?.find === OPENREEL_EXT_MERGE_KEY);
		const blob = (at >= 0 ? readBlob(merge[at].replace) : null) ?? { v: 1 };
		for (const [bucket, entry] of ext) {
			blob[bucket] = { ...((blob[bucket] as Record<string, unknown> | undefined) ?? {}), [clipId]: entry };
		}
		const replace = JSON.stringify(blob);
		next.merge =
			at >= 0
				? merge.map((m, i) => (i === at ? { ...m, replace } : m))
				: [...merge, { find: OPENREEL_EXT_MERGE_KEY, replace }];
	}

	return { ...p, _shotstack: next } as unknown as P;
}
