/**
 * The Media Library's search box: what it matches and what it shows when
 * nothing does.
 *
 * It matches the names of files in this project's library; Cloud Sources,
 * further down, runs the same words against connected storage. A title or any
 * other clip on the timeline is not a library file, so it was never a match;
 * but an empty result showed the empty library's "Drag files here or click to
 * import" box, which read as "your library is empty" and said nothing about
 * the search. An empty result now names the search and what the box covers.
 *
 * Pure: `test/editor-interaction-fixes.test.ts` runs it without React.
 */

export const MEDIA_SEARCH_PLACEHOLDER = "Search files by name";

/** Under "No files match …": what the box searches, and what it does not. */
export const MEDIA_SEARCH_SCOPE_NOTE =
	"This box searches the names of files in Media Library and Cloud Sources. Clips on the timeline, such as titles, are not files, so they are not listed here.";

export function filterMediaLibrary<
	T extends { name: string; isPlaceholder?: boolean },
>(items: readonly T[], opts: { query: string; onlyMissing: boolean }): T[] {
	const query = opts.query.trim().toLowerCase();
	return items.filter(
		(item) =>
			(!query || item.name.toLowerCase().includes(query)) &&
			(!opts.onlyMissing || Boolean(item.isPlaceholder)),
	);
}

/**
 * What the list shows when it has no rows, or null when it has some.
 * - "no-match": a search found nothing (whatever the library holds).
 * - "no-missing": only missing files were asked for and none are.
 * - "empty-library": nothing has been added yet: the import box.
 */
export type MediaLibraryEmptyState =
	| "no-match"
	| "no-missing"
	| "empty-library"
	| null;

export function mediaLibraryEmptyState(input: {
	libraryCount: number;
	shownCount: number;
	query: string;
	onlyMissing: boolean;
}): MediaLibraryEmptyState {
	if (input.shownCount > 0) return null;
	if (input.query.trim()) return "no-match";
	if (input.onlyMissing && input.libraryCount > 0) return "no-missing";
	return "empty-library";
}
