/**
 * A stored page can be planned when it was ingested, or when it is selected
 * and still has text or media after a later fetch failed.
 */

export function websitePageReadable(opts: {
	status: string;
	hasStoredContent: boolean;
	pageId: string;
	selectedFileIds: ReadonlySet<string>;
}): boolean {
	if (!opts.hasStoredContent) return false;
	if (opts.status === "ingested") return true;
	for (const id of opts.selectedFileIds) {
		if (id === `${opts.pageId}:text` || id.startsWith(`${opts.pageId}:media:`)) {
			return true;
		}
	}
	return false;
}
