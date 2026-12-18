/**
 * shotstack-metadata-store.ts — Session-scoped Zustand store for ShotStack
 * sidecar data (`_shotstack`) that must survive OpenReel editor operations
 * but is NOT persisted to IndexedDB.  Re-populated on every template load
 * from the DB's ShotStack JSON.
 */

import { create } from "zustand";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";

export interface ShotstackMergeEntry {
	find: string;
	/**
	 * The authored fallback: what this field showed before it was bound, and what
	 * generate renders when a row has no value for it. Never store `""` for a
	 * field that has real content — that blanks the clip on every generate.
	 */
	replace: string;
	/** Type hint for merge field UI. */
	type?: "text" | "image" | "video" | "audio";
}

export interface ShotstackMetadata {
	merge?: ShotstackMergeEntry[];
	background?: string;
	fonts?: Array<{ family: string; src: string }>;
	soundtrack?: { src: string; volume?: number; effect?: string };
	outputOverrides?: Record<string, unknown>;
	rawClipData?: Record<string, Record<string, unknown>>;
	captionSourceBySubtitleId?: Record<string, { originalClip: unknown }>;
	/**
	 * Which preset each background clip was generated from, by clip id. The PNG
	 * itself cannot say — this is what lets the Inspector show the swatch the
	 * user picked instead of guessing from the image.
	 */
	backgroundClipData?: Record<string, { presetId?: string }>;
}

export interface ShotstackMetadataState {
	metadata: ShotstackMetadata;

	/** Replace the entire metadata blob (called on project load). */
	setMetadata: (metadata: ShotstackMetadata) => void;

	/** Get the current metadata snapshot. */
	getMetadata: () => ShotstackMetadata;

	/** Update a single merge entry's `replace` value. */
	updateMergeValue: (find: string, replace: string) => void;

	/**
	 * Register a merge field, or adopt a fallback for one that already exists.
	 *
	 * An existing entry keeps its fallback unless a non-empty one is supplied, so
	 * re-binding a clip can never wipe the authored default.
	 */
	addMergeEntry: (entry: ShotstackMergeEntry) => void;

	/** Remove a merge entry by its `find` key. */
	removeMergeEntry: (find: string) => void;

	/** Rename a key in place, keeping the fallback (and dropping a dup `to`). */
	renameMergeEntry: (from: string, to: string) => void;

	/** Reset to empty metadata. */
	clear: () => void;
}

const EMPTY_METADATA: ShotstackMetadata = {};

const normKey = normalizeMergeKey;

export const useShotstackMetadataStore = create<ShotstackMetadataState>()(
	(set, get) => ({
		metadata: { ...EMPTY_METADATA },

		setMetadata: (metadata: ShotstackMetadata) => set({ metadata }),

		getMetadata: () => get().metadata,

		updateMergeValue: (find: string, replace: string) => {
			const { metadata } = get();
			const merge = (metadata.merge ?? []).map((m) =>
				normKey(m.find) === normKey(find) ? { ...m, replace } : m,
			);
			set({ metadata: { ...metadata, merge } });
		},

		addMergeEntry: (entry: ShotstackMergeEntry) => {
			const { metadata } = get();
			const merge = metadata.merge ?? [];
			const key = normKey(entry.find);
			if (!key) return;
			const idx = merge.findIndex((m) => normKey(m.find) === key);
			const fallback = String(entry.replace ?? "");
			if (idx >= 0) {
				const existing = merge[idx];
				const next = [...merge];
				next[idx] = {
					...existing,
					find: key,
					// Only a real value may replace a fallback; "" means "no opinion".
					replace: fallback !== "" ? fallback : String(existing.replace ?? ""),
					type: entry.type ?? existing.type,
				};
				set({ metadata: { ...metadata, merge: next } });
				return;
			}
			set({
				metadata: {
					...metadata,
					merge: [...merge, { ...entry, find: key, replace: fallback }],
				},
			});
		},

		removeMergeEntry: (find: string) => {
			const { metadata } = get();
			const key = normKey(find);
			const merge = (metadata.merge ?? []).filter(
				(m) => normKey(m.find) !== key,
			);
			set({ metadata: { ...metadata, merge } });
		},

		renameMergeEntry: (from: string, to: string) => {
			const fromKey = normKey(from);
			const toKey = normKey(to);
			if (!fromKey || !toKey || fromKey === toKey) return;
			const { metadata } = get();
			const merge = metadata.merge ?? [];
			const source = merge.find((m) => normKey(m.find) === fromKey);
			if (!source) return;
			const existingTo = merge.find((m) => normKey(m.find) === toKey);
			const next: ShotstackMergeEntry[] = [];
			for (const m of merge) {
				const k = normKey(m.find);
				if (k === toKey) continue;
				if (k === fromKey) {
					next.push({
						...source,
						find: toKey,
						// Merging into an occupied key keeps whichever side has content.
						replace: String(existingTo?.replace || source.replace || ""),
						type: source.type ?? existingTo?.type,
					});
					continue;
				}
				next.push(m);
			}
			set({ metadata: { ...metadata, merge: next } });
		},

		clear: () => set({ metadata: { ...EMPTY_METADATA } }),
	}),
);
