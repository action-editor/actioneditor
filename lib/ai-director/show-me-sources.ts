/** Show me target for a website or RSS link in the user's question. */

export interface SourceShowMe {
	kind: "website" | "rss";
	url: string;
	label: string;
}

const URL_RE = /https?:\/\/[^\s<>"')]+/i;

function cleanUrl(text: string): string {
	const raw = text.match(URL_RE)?.[0]?.replace(/[.,]+$/, "") ?? "";
	if (!raw) return "";
	try {
		return new URL(raw).toString();
	} catch {
		return "";
	}
}

function hostLabel(url: string, fallback: string): string {
	if (!url) return fallback;
	try {
		return new URL(url).hostname.replace(/^www\./i, "");
	} catch {
		return fallback;
	}
}

/** A website or feed the Show me button should drop into Sources. */
export function sourceShowMe(text: string): SourceShowMe | null {
	const url = cleanUrl(text);
	const feedish =
		/\brss\b|\batom\b|\bfeed\b/i.test(text) ||
		/\/(rss|atom|feed)(\.xml)?(\?|$)/i.test(url);
	if (feedish) {
		return { kind: "rss", url, label: hostLabel(url, "RSS feeds") };
	}
	if (!/\bwebsite\b|\bweb site\b|\bsite\b|\bwebpage\b/i.test(text)) return null;
	return { kind: "website", url, label: hostLabel(url, "Websites") };
}
