/**
 * Splits plain text into text and web-address parts, so a message such as
 * HOSTED_POSTING_ENDED_MESSAGE can show its addresses as links. A trailing
 * ")", "." or "," stays text. Pure and browser-safe.
 */

export type LinkPart = { kind: "text"; text: string } | { kind: "link"; href: string };

const URL_RE = /https?:\/\/[^\s<>"')]+[^\s<>"').,;:!?]/g;

export function linkParts(text: string): LinkPart[] {
	const out: LinkPart[] = [];
	let last = 0;
	for (const m of text.matchAll(URL_RE)) {
		const at = m.index ?? 0;
		if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
		out.push({ kind: "link", href: m[0] });
		last = at + m[0].length;
	}
	if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
	return out;
}
