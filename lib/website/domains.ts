/** Host used to group website pages. `www` is ignored so it matches the bare domain. */

export function websiteDomain(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
	} catch {
		return url.trim().toLowerCase();
	}
}

export function groupByDomain<T extends { url: string }>(
	items: T[],
): Array<{ domain: string; items: T[] }> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const domain = websiteDomain(item.url);
		const list = groups.get(domain);
		if (list) list.push(item);
		else groups.set(domain, [item]);
	}
	return [...groups.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([domain, grouped]) => ({ domain, items: grouped }));
}
