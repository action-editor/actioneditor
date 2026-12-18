/**
 * A feed cut down to its newest items, for the one place a whole feed cannot
 * go: a tab's request to our server, which the host refuses over 4.5 MB
 * (FEED_POST_MAX_BYTES leaves room for JSON escaping). A long-running podcast
 * lists every episode it ever published; a check only needs the newest, and
 * the first check keeps at most a hundred.
 *
 * Text only, no parser: the channel's own lines before the first item and
 * after the last are kept as they are, and whole `<item>` (RSS) or `<entry>`
 * (Atom) blocks are kept from the newer end until the budget is spent. Which
 * end is newer is read from the first and last items' dates; with no dates
 * the top is taken as newest, as feeds are written.
 *
 * Browser-safe: the tab runs it (packages/actioneditor-editor/services/mcp-relay-handlers.ts).
 */

export interface TrimmedFeed {
	xml: string;
	trimmed: boolean;
	/** Items in the document, and how many were kept. */
	total: number;
	kept: number;
}

const ITEM = /<(item|entry)(?=[\s>])[^>]*>[\s\S]*?<\/\1\s*>/g;
const DATE = /<(?:pubDate|published|updated|dc:date)\b[^>]*>([^<]+)</i;

const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).length;

function dateOf(item: string): number {
	const at = Date.parse(DATE.exec(item)?.[1]?.trim() ?? "");
	return Number.isFinite(at) ? at : Number.NaN;
}

export function trimFeedXml(xml: string, maxBytes: number): TrimmedFeed {
	// A string of n UTF-16 units is at most 3n bytes; most feeds stop here.
	if (xml.length * 3 <= maxBytes || bytes(xml) <= maxBytes) return { xml, trimmed: false, total: 0, kept: 0 };

	const spans: Array<[number, number]> = [];
	for (const m of xml.matchAll(ITEM)) spans.push([m.index, m.index + m[0].length]);
	if (!spans.length) return { xml, trimmed: false, total: 0, kept: 0 };

	const head = xml.slice(0, spans[0][0]);
	const tail = xml.slice(spans[spans.length - 1][1]);
	const itemAt = (i: number) => xml.slice(spans[i][0], spans[i][1]);

	const first = dateOf(itemAt(0));
	const last = dateOf(itemAt(spans.length - 1));
	const newestLast = Number.isFinite(first) && Number.isFinite(last) && last > first;

	let room = maxBytes - bytes(head) - bytes(tail);
	const keep: string[] = [];
	for (let n = 0; n < spans.length; n++) {
		const item = itemAt(newestLast ? spans.length - 1 - n : n);
		const cost = bytes(item) + 1;
		if (cost > room) break;
		room -= cost;
		keep.push(item);
	}
	if (newestLast) keep.reverse();
	return { xml: `${head}${keep.join("\n")}${tail}`, trimmed: true, total: spans.length, kept: keep.length };
}
