/**
 * Canonical ids for pipeline `generation_settings.selectedFiles`.
 *
 * The Sources accordion keys App Storage as `__shared_storage__`. Older
 * writes used a random folder id, or the literal provider name `"HighLevel"`, so persisted selections
 * survived in JSON but did not rematch under the accordion after reload.
 */

import { sharedGhlLocationId } from "@/lib/site/settings";

/** Same sentinel the Sources tab uses for "My Files" / App Storage. */
export const SHARED_STORAGE_SOURCE_ID = "__shared_storage__";

/**
 * This site's shared HighLevel location (lib/site/settings.ts sharedGhlLocationId), or null when
 * it has none. In the browser, where neither the server variable nor the site setting is known,
 * `PUBLIC_GHL_SHARED_LOCATION_ID` names it (it is public: it is in every file address there).
 */
export function sharedGhlLocationIdHere(): string | null {
	return sharedGhlLocationId() ?? (process.env.PUBLIC_GHL_SHARED_LOCATION_ID?.trim() || null);
}

export function selectedFileCompositeKey(sourceId: string, fileId: string): string {
	return `${sourceId}::${fileId}`;
}

/**
 * True when the URL itself names the shared location. Only the filesafe
 * address does; `files.leadconnectorhq.com/file/{id}/{name}` (uploads since
 * 2026-11-10) names no location, so this is false for it and the location
 * comes from the ledger (resolveTemplateMediaLocations, ledgerLocationsByUrl).
 */
export function isSharedGhlMediaUrl(url?: string | null): boolean {
	const id = sharedGhlLocationIdHere();
	if (!url || !id) return false;
	return (
		url.includes(`/${id}/`) ||
		url.includes(`filesafe.space/${id}`)
	);
}

/**
 * Map a stored (provider, sourceId) pair — and optionally the file URL — onto
 * the accordion id the Sources tab actually lists.
 */
export function normalizeSelectedFileSource(
	provider: string | null | undefined,
	sourceId: string | null | undefined,
	url?: string | null,
): { provider: string; sourceId: string } {
	const p = (provider ?? "").trim();
	const raw = (sourceId ?? "").trim();

	if (
		p === "SharedStorage" ||
		raw === SHARED_STORAGE_SOURCE_ID ||
		raw === "SharedStorage"
	) {
		return { provider: "SharedStorage", sourceId: SHARED_STORAGE_SOURCE_ID };
	}


	if (p === "Rss" || raw.startsWith("rss:")) {
		const id = raw.startsWith("rss:") ? raw.slice(4).trim() : raw;
		return { provider: "Rss", sourceId: id ? `rss:${id}` : raw };
	}

	if (p === "Website" || raw.startsWith("web:")) {
		const id = raw.startsWith("web:") ? raw.slice(4).trim() : raw;
		return { provider: "Website", sourceId: id ? `web:${id}` : raw };
	}

	if (p === "HighLevel") {
		const handoff =
			raw === "HighLevel" ||
			(raw !== "" && raw === sharedGhlLocationIdHere()) ||
			raw === "" ||
			(isSharedGhlMediaUrl(url) && (raw === "HighLevel" || !raw));
		if (handoff) {
			return { provider: "SharedStorage", sourceId: SHARED_STORAGE_SOURCE_ID };
		}
		return { provider: "HighLevel", sourceId: raw };
	}

	return { provider: p, sourceId: raw };
}

export function selectedFileBelongsToSource(
	file: {
		provider?: string | null;
		sourceId?: string | null;
		url?: string | null;
	},
	accordionId: string,
	accordionProvider: string,
): boolean {
	const fileN = normalizeSelectedFileSource(file.provider, file.sourceId, file.url);
	const accN = normalizeSelectedFileSource(accordionProvider, accordionId);
	return fileN.provider === accN.provider && fileN.sourceId === accN.sourceId;
}

/**
 * Drop every selected file that belongs to one accordion source, leaving the
 * rest. Used by "Deselect" on a source header so My Files can be cleared
 * without touching another source (and vice versa).
 */
export function omitSelectedFilesForSource<
	T extends {
		provider?: string | null;
		sourceId?: string | null;
		url?: string | null;
	},
>(
	files: Record<string, T>,
	accordionId: string,
	accordionProvider: string,
): Record<string, T> {
	const next: Record<string, T> = {};
	for (const [key, file] of Object.entries(files)) {
		if (!selectedFileBelongsToSource(file, accordionId, accordionProvider)) {
			next[key] = file;
		}
	}
	return next;
}

export function selectedFileLookupKey(
	accordionProvider: string,
	accordionId: string,
	fileId: string,
): string {
	const n = normalizeSelectedFileSource(accordionProvider, accordionId);
	return selectedFileCompositeKey(n.sourceId, fileId);
}

/** Build a SelectedFile-shaped entry for one visible accordion file. */
export function selectedFileFromVisibleItem(
	accordionProvider: string,
	accordionId: string,
	item: {
		id: string;
		name: string;
		url?: string;
		contentType?: string;
	},
): {
	fileId: string;
	sourceId: string;
	provider: string;
	name: string;
	url?: string;
	contentType?: string;
} {
	const n = normalizeSelectedFileSource(accordionProvider, accordionId, item.url);
	return {
		fileId: item.id,
		sourceId: n.sourceId,
		provider: n.provider,
		name: item.name,
		url: item.url,
		contentType: item.contentType,
	};
}

/**
 * Who put each file on the pipeline, by file id, where that was not the
 * pipeline's owner: the entry's `addedBy`, which only the server writes
 * (lib/pipeline/selection-names.ts withWhoAdded). A file a colleague brought
 * stays the pipeline's after they left it.
 */
export function selectionAdders(raw: unknown): Map<string, string> {
	const out = new Map<string, string>();
	if (!raw || typeof raw !== "object") return out;
	for (const entry of Object.values(raw as Record<string, unknown>)) {
		const file = entry as { fileId?: unknown; addedBy?: unknown } | null | undefined;
		if (typeof file?.fileId === "string" && typeof file.addedBy === "string" && file.addedBy) out.set(file.fileId, file.addedBy);
	}
	return out;
}

type SelectedFileLike = {
	fileId: string;
	sourceId: string;
	provider: string;
	url?: string;
};

/**
 * Rewrite a persisted `selectedFiles` map (or legacy array) so keys and
 * `sourceId`/`provider` fields match the Sources accordion.
 */
export function normalizeSelectedFilesRecord<T extends SelectedFileLike>(
	raw: Record<string, T> | T[] | null | undefined,
): Record<string, T> {
	const items: T[] = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object"
			? Object.values(raw)
			: [];
	const out: Record<string, T> = {};
	for (const file of items) {
		if (!file || typeof file !== "object" || !file.fileId) continue;
		const n = normalizeSelectedFileSource(file.provider, file.sourceId, file.url);
		out[selectedFileCompositeKey(n.sourceId, file.fileId)] = {
			...file,
			sourceId: n.sourceId,
			provider: n.provider,
		};
	}
	return out;
}

/**
 * Fold a stored source selection into an open tab's, keeping only what the tab
 * changed since it last read (`known`): its additions and edits win, its
 * removals stay removed, and everything else is the stored copy. Files added
 * elsewhere (the MCP, another tab) survive the tab's next save.
 */
export function mergeSelectedFiles<T>(
	local: Record<string, T>,
	known: Record<string, T>,
	stored: Record<string, T>,
): Record<string, T> {
	const out: Record<string, T> = { ...stored };
	for (const [key, file] of Object.entries(local)) {
		if (!(key in known) || JSON.stringify(file) !== JSON.stringify(known[key])) {
			out[key] = file;
		}
	}
	for (const key of Object.keys(known)) {
		if (!(key in local)) delete out[key];
	}
	return out;
}
