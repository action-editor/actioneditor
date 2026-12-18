/**
 * rename-merge-key.ts — rename a merge field across a whole pipeline.
 *
 * Renaming a column is one rewrite, not "rebind this clip and leave the old
 * column behind as Unused". The name is simultaneously the token in every ratio
 * template, the `edit.merge` entry, the table column, and every row's cell key —
 * so if any one of those is missed the template quietly stops matching its own
 * spreadsheet, which is the exact failure this whole model exists to avoid.
 *
 * Written as pure functions over JSON (an edit, a settings patch) so the UI, the
 * MCP tool, and the tests all drive the same code, and so renaming a template
 * that nobody has open needs nothing more than a PATCH.
 */

import { MERGE_CLIP_META_KEY } from "@/lib/clip/merge";
import {
	isMetadataMergeKey,
	mergeToken,
	normalizeMergeKey,
} from "./merge-keys";
import { remapRowClipFields, type MergeData } from "./merge-data";

/** Why a rename was refused, in words a UI can show unchanged. */
export class MergeKeyRenameError extends Error {
	constructor(
		message: string,
		public readonly code: "invalid" | "reserved" | "conflict",
	) {
		super(message);
		this.name = "MergeKeyRenameError";
	}
}

export interface RenameMergeKeyInput {
	from: string;
	to: string;
	/**
	 * Fold `from` into an existing `to` column instead of refusing. Each cell
	 * keeps a non-empty `to`, else takes `from`.
	 */
	merge?: boolean;
}

export interface NormalizedRename {
	from: string;
	to: string;
	merge: boolean;
}

/**
 * Validate a rename before anything is rewritten.
 *
 * `existingKeys` is every key the pipeline already knows (template bindings plus
 * table columns); a collision with one of those is refused unless the caller
 * explicitly asked to merge, because silently combining two columns of customer
 * data is not a recoverable mistake.
 */
export function normalizeRename(
	input: RenameMergeKeyInput,
	existingKeys: string[] = [],
): NormalizedRename {
	const from = normalizeMergeKey(input.from);
	const to = normalizeMergeKey(input.to);
	if (!from || !to) {
		throw new MergeKeyRenameError(
			"A merge field name needs at least one letter or number.",
			"invalid",
		);
	}
	// Plumbing keys are not merge fields; renaming one would break the caption
	// or CFS pipeline that reads it by name.
	if (isMetadataMergeKey(from) || isMetadataMergeKey(to)) {
		throw new MergeKeyRenameError(
			`${isMetadataMergeKey(from) ? from : to} is a reserved key and cannot be renamed.`,
			"reserved",
		);
	}
	const merge = !!input.merge;
	if (from !== to && !merge) {
		const taken = existingKeys.map(normalizeMergeKey).includes(to);
		if (taken) {
			throw new MergeKeyRenameError(
				`${to} already exists. Pick another name, or merge the two columns.`,
				"conflict",
			);
		}
	}
	return { from, to, merge };
}

/* ------------------------------------------------------------------ */
/*  Edits                                                              */
/* ------------------------------------------------------------------ */

/** Rewrite `{{ FROM }}` to `{{ TO }}` anywhere in a string. */
export function renameTokensInString(
	value: string,
	from: string,
	to: string,
): string {
	if (!value.includes("{{")) return value;
	const pattern = new RegExp(`\\{\\{\\s*${from}\\s*\\}\\}`, "gi");
	return value.replace(pattern, mergeToken(to));
}

interface EditLike {
	merge?: Array<{ find?: string; replace?: string; [k: string]: unknown }>;
	timeline?: {
		tracks?: Array<{ clips?: Array<Record<string, unknown>> }>;
		[k: string]: unknown;
	};
	[k: string]: unknown;
}

export interface RenameInEditResult {
	/** How many clips, tokens and merge entries changed. */
	touched: number;
	/** Clip ids whose binding moved, for the confirm copy. */
	clipIds: string[];
}

/**
 * Rewrite one ShotStack edit in place.
 *
 * Covers all three ways a key can appear: the `openreelMerge` binding marker,
 * a `{{ TOKEN }}` inside `asset.text` / `asset.src` (hand-typed or written by
 * export), and the `edit.merge` entry that holds the fallback.
 */
export function renameMergeKeyInEdit(
	edit: EditLike,
	from: string,
	to: string,
	options: { merge?: boolean } = {},
): RenameInEditResult {
	const fromKey = normalizeMergeKey(from);
	const toKey = normalizeMergeKey(to);
	if (!fromKey || !toKey || fromKey === toKey) return { touched: 0, clipIds: [] };

	let touched = 0;
	const clipIds: string[] = [];

	for (const track of edit.timeline?.tracks ?? []) {
		for (const clip of track.clips ?? []) {
			if (!clip || typeof clip !== "object") continue;
			let clipTouched = false;

			const marker = clip[MERGE_CLIP_META_KEY];
			if (
				marker &&
				typeof marker === "object" &&
				normalizeMergeKey((marker as Record<string, unknown>).key) === fromKey
			) {
				clip[MERGE_CLIP_META_KEY] = { ...marker, key: toKey };
				clipTouched = true;
			}

			const asset = clip.asset as Record<string, unknown> | undefined;
			for (const field of ["text", "src", "html"]) {
				const value = asset?.[field];
				if (typeof value !== "string") continue;
				const next = renameTokensInString(value, fromKey, toKey);
				if (next !== value) {
					asset![field] = next;
					clipTouched = true;
				}
			}

			if (clipTouched) {
				touched++;
				if (typeof clip.id === "string" && clip.id) clipIds.push(clip.id);
			}
		}
	}

	const list = Array.isArray(edit.merge) ? [...edit.merge] : [];
	const fromIndex = list.findIndex((m) => normalizeMergeKey(m?.find) === fromKey);
	if (fromIndex >= 0) {
		const toIndex = list.findIndex((m) => normalizeMergeKey(m?.find) === toKey);
		const fromEntry = list[fromIndex];
		if (toIndex >= 0 && toIndex !== fromIndex) {
			// Merging: whichever fallback has content wins, `to` first.
			if (options.merge) {
				const toEntry = list[toIndex];
				const winner =
					String(toEntry.replace ?? "").trim() || String(fromEntry.replace ?? "");
				list[toIndex] = { ...toEntry, find: toKey, replace: winner };
			}
			list.splice(fromIndex, 1);
		} else {
			list[fromIndex] = { ...fromEntry, find: toKey };
		}
		edit.merge = list;
		touched++;
	}

	return { touched, clipIds };
}

/* ------------------------------------------------------------------ */
/*  Merge data                                                         */
/* ------------------------------------------------------------------ */

/**
 * Rewrite the table: the column list, every row's cell key, and every row's
 * per-field clip selection.
 */
export function renameMergeKeyInMergeData(
	data: MergeData | null | undefined,
	from: string,
	to: string,
	options: { merge?: boolean } = {},
): MergeData {
	const fromKey = normalizeMergeKey(from);
	const toKey = normalizeMergeKey(to);
	const rows = data?.rows ?? [];
	if (!fromKey || !toKey || fromKey === toKey) {
		return { rows: [...rows], ...(data?.columns ? { columns: [...data.columns] } : {}) };
	}

	const columns: string[] = [];
	for (const raw of data?.columns ?? []) {
		const key = normalizeMergeKey(raw);
		const next = key === fromKey ? toKey : key;
		if (next && !columns.includes(next)) columns.push(next);
	}

	const nextRows = rows.map((row) => {
		const { [fromKey]: fromValue, ...rest } = row.values;
		const values: Record<string, string> = { ...rest };
		if (fromValue !== undefined) {
			const existing = (values[toKey] ?? "").trim();
			// Only a merge can find an occupied cell; a plain rename cannot.
			values[toKey] = options.merge && existing ? values[toKey] : fromValue;
		}

		const clips = remapRowClipFields(row, fromKey, toKey);

		return {
			...row,
			values,
			...clips,
		};
	});

	return {
		rows: nextRows.map(({ clipBindings, clipIdeas, ...r }) => ({
			...r,
			...(clipBindings ? { clipBindings } : {}),
			...(clipIdeas ? { clipIdeas } : {}),
		})),
		...(columns.length > 0 ? { columns } : {}),
	};
}

/** Rewrite the always-present field list. */
export function renameMergeKeyInDefaults(
	defaults: string[] | undefined,
	from: string,
	to: string,
): string[] {
	const fromKey = normalizeMergeKey(from);
	const toKey = normalizeMergeKey(to);
	const out: string[] = [];
	for (const raw of defaults ?? []) {
		const key = normalizeMergeKey(raw);
		const next = key === fromKey ? toKey : key;
		if (next && !out.includes(next)) out.push(next);
	}
	return out;
}
