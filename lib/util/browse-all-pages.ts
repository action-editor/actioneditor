/**
 * Walk every page of a folder listing.
 *
 * Browse APIs page at 100 (HighLevel's native size). A UI that fetches once therefore hides everything after the hundredth
 * file — which is how a busy subfolder looks truncated even when the root,
 * with only a handful of folders, looks fine.
 */

export const BROWSE_PAGE = 100;
export const BROWSE_MAX_PAGES = 20;

export async function fetchAllBrowsePages<T = Record<string, unknown>>(
	buildUrl: (offset: number, limit: number) => string,
	init?: RequestInit,
): Promise<{
	items: T[];
	firstPage: Record<string, unknown>;
}> {
	const all: T[] = [];
	const seen = new Set<string>();
	let firstPage: Record<string, unknown> = {};

	for (let page = 0; page < BROWSE_MAX_PAGES; page++) {
		const offset = page * BROWSE_PAGE;
		const res = await fetch(buildUrl(offset, BROWSE_PAGE), {
			credentials: "include",
			...init,
		});
		const data = (await res.json().catch(() => ({}))) as Record<
			string,
			unknown
		>;
		if (page === 0) firstPage = data;
		if (!res.ok) {
			throw new Error(
				(typeof data.error === "string" && data.error) ||
					`Browse failed (${res.status})`,
			);
		}
		const raw = Array.isArray(data.items) ? data.items : [];
		let added = 0;
		for (const row of raw) {
			if (!row || typeof row !== "object") continue;
			const rec = row as Record<string, unknown>;
			const id = rec.id != null ? String(rec.id) : "";
			if (id && seen.has(id)) continue;
			if (id) seen.add(id);
			all.push(rec as T);
			added++;
		}
		if (added === 0) break;
		if (data.has_more === false) break;
		const total =
			typeof data.total === "number"
				? data.total
				: typeof data.total_count === "number"
					? data.total_count
					: undefined;
		if (typeof total === "number" && all.length >= total) break;
		if (raw.length < BROWSE_PAGE) break;
	}

	return { items: all, firstPage };
}
