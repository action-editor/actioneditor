/**
 * Time on a split file. A large upload is stored as part files that overlap at each seam
 * (lib/bulk-generate/source-parts.ts, DEFAULT_PART_OVERLAP_SEC). Once
 * identity joins them, each part is an address of one canonical file that
 * starts `offsetMs` into it. This is the arithmetic for that, pure: no
 * database, no browser API.
 *
 *   - partsOfManifest: a manifest's parts at their starts in whole
 *     milliseconds, or why it cannot prove they belong together. The rules of
 *     source_file_join_parts,
 *     so a new upload (lib/source/identity-write.ts identitySplitParts) and the
 *     join of an earlier one (scripts/join-split-parts.ts) read a manifest alike.
 *   - wholeMs, wholeSec, localSec: a part's own time on the whole file, and
 *     back. wholeMs is the records' rule (lib/source/store/records:
 *     t0_ms = ms(local) + offset), so a time it gives is a record's.
 *   - partAt: the part that answers a whole-file time, the latest that starts
 *     at or before it (the plan's rule, which the store's addressAt applies
 *     to the addresses a person reaches).
 *   - nextStartMs, partEndMs, partsHolding: where the next part starts, where
 *     a part's own footage ends, and which parts hold a time (two in an
 *     overlap).
 *   - dedupeOverlap: of the records two parts made of their overlap, the ones
 *     of the part that answers each record's start.
 */

import { DEFAULT_PART_OVERLAP_SEC, globalToLocal, localToGlobal } from "@/lib/bulk-generate/source-parts";
import { ms, sec } from "@/lib/source/store/records/ids";

/** One part of a split file. */
export interface FilePart {
	/** The part's file id where it is stored. */
	fileId: string;
	/** Where the part starts on the whole file, in whole milliseconds. */
	offsetMs: number;
	/** The part's own running time in whole milliseconds, when known. */
	durationMs?: number | null;
}

/** A part as its manifest lists it: `part` is its place there, from 1. */
export interface ManifestPart extends FilePart {
	part: number;
}

/**
 * Why a manifest proves nothing: no-manifest (no list of parts), single (one
 * part), not-own (its first part is another file: a re-chunk lists new copies
 * of a file that stays whole), bad (a part with no numeric start, a start
 * below 0 or past what offset_ms holds, part 1 not at 0, starts that do not
 * rise, a file id twice, more than MANIFEST_MAX_PARTS parts).
 */
export type ManifestRefusal = "no-manifest" | "single" | "not-own" | "bad";

export interface ManifestParts {
	/** Every part with a file id, part 1 first, in manifest order (so by start). */
	parts: ManifestPart[];
	/** The places of parts the manifest gives no file id: nothing names them. */
	skipped: number[];
}

/** source_file_join_parts reads at most this many parts. */
export const MANIFEST_MAX_PARTS = 1000;

/** offset_ms is a 32-bit integer. */
const MAX_OFFSET_MS = 2_147_483_647;

/** SQL's btrim(text): the spaces at both ends, nothing else. */
const spaceTrim = (s: string) => s.replace(/^ +| +$/g, "");

/**
 * The parts a manifest (external_media_transcripts.parts_json on part 1's
 * row, `firstFileId`) lists, at their starts in whole milliseconds
 * (Math.round(startSec * 1000)), or why it proves nothing (ManifestRefusal).
 * File ids lose the spaces at their ends, as btrim takes them in SQL; a part
 * with none is skipped, not refused.
 */
export function partsOfManifest(firstFileId: string, raw: unknown): ManifestParts | { refused: ManifestRefusal } {
	const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { parts?: unknown }).parts : undefined;
	if (!Array.isArray(list)) return { refused: "no-manifest" };
	if (list.length < 2) return { refused: "single" };
	if (list.length > MANIFEST_MAX_PARTS) return { refused: "bad" };
	const first = typeof firstFileId === "string" ? spaceTrim(firstFileId) : "";
	const parts: ManifestPart[] = [];
	const skipped: number[] = [];
	const seen = new Set<string>();
	let previous = -1;
	for (const [i, entry] of list.entries()) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { refused: "bad" };
		const { fileId, startSec, endSec, durationSec } = entry as Record<string, unknown>;
		if (typeof startSec !== "number" || !Number.isFinite(startSec)) return { refused: "bad" };
		if (startSec < 0 || startSec > MAX_OFFSET_MS / 1000) return { refused: "bad" };
		const id = typeof fileId === "string" ? spaceTrim(fileId) : "";
		const offsetMs = ms(startSec);
		if (i === 0) {
			if (!first || id !== first) return { refused: "not-own" };
			if (offsetMs !== 0) return { refused: "bad" };
		} else if (offsetMs <= previous || (id && seen.has(id))) {
			return { refused: "bad" };
		}
		previous = offsetMs;
		if (!id) {
			skipped.push(i + 1);
			continue;
		}
		seen.add(id);
		const length =
			typeof durationSec === "number" && durationSec > 0
				? durationSec
				: typeof endSec === "number"
					? endSec - startSec
					: Number.NaN;
		parts.push({ part: i + 1, fileId: id, offsetMs, durationMs: Number.isFinite(length) && length > 0 ? ms(length) : null });
	}
	return { parts, skipped };
}

/**
 * Whether a manifest names `fileId` as its part 1: the manifest of that
 * file's own split upload, whose later parts are named as the uploader's
 * files (C7), as against a re-chunk's, whose part 1 is a new copy. A save
 * route lets only the account that claimed the row write one. Pure.
 */
export function manifestOfFile(fileId: string, raw: unknown): boolean {
	const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { parts?: unknown }).parts : undefined;
	if (!Array.isArray(list) || list.length < 2) return false;
	const entry: unknown = list[0];
	const id = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as { fileId?: unknown }).fileId : undefined;
	const first = typeof fileId === "string" ? spaceTrim(fileId) : "";
	return first !== "" && typeof id === "string" && spaceTrim(id) === first;
}

/**
 * A part's own time `localSec` on the whole file, in whole milliseconds: the
 * records' rule (ms(local) + offset), so two parts that saw the same moment
 * give the same time, and so the same record id.
 */
export function wholeMs(part: Pick<FilePart, "offsetMs">, localSec: number): number {
	return ms(localSec) + part.offsetMs;
}

/** A part's own time on the whole file, in seconds. */
export function wholeSec(part: Pick<FilePart, "offsetMs">, localSec: number): number {
	return localToGlobal({ startSec: sec(part.offsetMs) }, localSec);
}

/** A whole-file time in the part's own seconds; 0 before the part starts. */
export function localSec(part: Pick<FilePart, "offsetMs">, atSec: number): number {
	return globalToLocal({ startSec: sec(part.offsetMs) }, atSec);
}

/**
 * The part that answers whole-file time `tMs`: the latest that starts at or
 * before it; of parts that start together (a part and a copy of it), the
 * first given. Null before the first part starts.
 */
export function partAt<P extends FilePart>(parts: readonly P[], tMs: number): P | null {
	let best: P | null = null;
	for (const p of parts) {
		if (p.offsetMs > tMs) continue;
		if (!best || p.offsetMs > best.offsetMs) best = p;
	}
	return best;
}

/** The first part start after `tMs`, or null: where the stretch a part at `tMs` answers ends. */
export function nextStartMs(parts: readonly FilePart[], tMs: number): number | null {
	let next: number | null = null;
	for (const p of parts) if (p.offsetMs > tMs && (next === null || p.offsetMs < next)) next = p.offsetMs;
	return next;
}

/**
 * Where a part's own footage ends on the whole file: its start plus its
 * running time, else the next part's start plus the overlap the upload was
 * split with (DEFAULT_PART_OVERLAP_SEC unless given). Null for a last part of
 * unknown length.
 */
export function partEndMs(parts: readonly FilePart[], part: FilePart, overlapSec: number = DEFAULT_PART_OVERLAP_SEC): number | null {
	if (part.durationMs != null && part.durationMs > 0) return part.offsetMs + part.durationMs;
	const next = nextStartMs(parts, part.offsetMs);
	return next === null ? null : next + ms(overlapSec);
}

/** The parts whose own footage holds whole-file time `tMs`: one, or two in an overlap (a last part of unknown length holds everything after its start). */
export function partsHolding<P extends FilePart>(parts: readonly P[], tMs: number, overlapSec: number = DEFAULT_PART_OVERLAP_SEC): P[] {
	return parts.filter((p) => {
		if (p.offsetMs > tMs) return false;
		const end = partEndMs(parts, p, overlapSec);
		return end === null || tMs < end;
	});
}

/**
 * Records made by several parts of one file, each with its part and its start
 * on the whole file (wholeMs): each part also covers the overlap past the next
 * part's start, so a moment there can come from both. Kept: the records whose
 * own part answers their start (partAt; a part at the same start answers
 * alike), in their order. Pass only the parts whose records are merged: a
 * part left out answers nothing, and the part before it keeps its overlap.
 */
export function dedupeOverlap<R>(parts: readonly FilePart[], records: readonly R[], at: (record: R) => { part: FilePart; t0Ms: number }): R[] {
	return records.filter((record) => {
		const { part, t0Ms } = at(record);
		const answering = partAt(parts, t0Ms);
		return answering === null || answering.offsetMs === part.offsetMs;
	});
}
