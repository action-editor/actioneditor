/**
 * Links in a page's words (the text block) and what every link to another
 * site tells search engines. Pure: shared by the server, the editor's preview
 * and tests.
 *
 * The words are plain text with four things read in them: a web or email
 * address becomes a link, `[words](address)` a link on those words,
 * `**words**` bold, and lines starting with "- " a bulleted list
 * (textSegments). Anything else, HTML included, is shown as typed.
 */

import { blockLinked, safeEmail, safeHref } from "./fields";
import type { PageBlock, PageJson } from "./types";

export interface TextPart {
	text: string;
	bold?: boolean;
	href?: string;
}

/**
 * The blocks of a page its own buttons lead to, by what each has after "#": the first block of that type or,
 * without one, the block with that id. A word that names nothing on the page is left out.
 */
export function linkedBlocks(blocks: readonly PageBlock[]): Map<string, string> {
	const words = new Set<string>();
	const look = (value: PageJson): void => {
		if (typeof value === "string") {
			const word = blockLinked(value);
			if (word) words.add(word);
		} else if (value && typeof value === "object") Object.values(value).forEach(look);
	};
	for (const block of blocks) look(block.props);
	return new Map(
		[...words].flatMap((word) => {
			const block = blocks.find((b) => b.type === word) ?? blocks.find((b) => b.id === word);
			return block ? [[word, block.id] as const] : [];
		}),
	);
}

/** Endings an address written without https:// is recognized by: "file.js" and "e.g." stay words. */
const DOMAIN = "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.){1,4}(?:com|org|net|io|ai|app|co|dev|me|tv|info|biz|us|uk|ca|au|de|fr|es|it|pt|br|in|jp|eu)";

/** No lookbehind (Safari before 16.4 can't read one, and the page would not load): what stands before an address is checked in `textParts`. */
export const FOUND = new RegExp(
	[
		"\\[(?<words>[^\\[\\]\\n]{1,200})\\]\\((?<target>[^\\s()]{1,500}(?:\\([^\\s()]{0,100}\\)[^\\s()]{0,400})?)\\)",
		"\\*\\*(?<bold>[^\\s*](?:[^\\n]{0,1000}?[^\\s*])??)\\*\\*",
		"(?<url>https://[^\\s<>\"]{3,500})",
		"(?<email>[a-z0-9][\\w.+-]{0,63}@(?:[a-z0-9-]{1,63}\\.){1,4}[a-z]{2,24})(?![\\w-])",
		`(?<bare>${DOMAIN}(?![\\w-]|\\.\\w)(?:/[^\\s<>"]{0,400})?)`,
	].join("|"),
	"gi",
);

/** An address in a sentence, without the sentence's own punctuation: "(see https://a.com/b)." → https://a.com/b */
function trimmed(address: string): string {
	let out = address;
	for (;;) {
		const last = out.at(-1) ?? "";
		const opens = out.split("(").length;
		const closes = out.split(")").length;
		if (/[.,;:!?'"*\]}…’”]/.test(last) || (last === ")" && closes > opens)) out = out.slice(0, -1);
		else return out;
	}
}

/** The address typed in `[words](address)`: https, this site's own path, an email, or a bare "example.com". Null: not one a page may link to. */
export function targetHref(raw: string): string | null {
	if (safeHref(raw)) return raw;
	if (safeEmail(raw)) return `mailto:${raw}`;
	const full = `https://${raw}`;
	return new RegExp(`^${DOMAIN}(?:[/?#]|$)`, "i").test(raw) && safeHref(full) ? full : null;
}

/** A paragraph as the parts to draw. The parts' text is all of the paragraph's, but for the marks that were read. */
export function textParts(paragraph: string, bold = false): TextPart[] {
	const out: TextPart[] = [];
	const add = (text: string, href?: string) => {
		const last = out.at(-1);
		if (!text) return;
		if (!href && last && !last.href && Boolean(last.bold) === bold) last.text += text;
		else out.push({ text, ...(bold ? { bold } : {}), ...(href ? { href } : {}) });
	};
	let at = 0;
	for (const match of paragraph.matchAll(FOUND)) {
		const { words, target, bold: strong, url, email, bare } = match.groups as Record<string, string | undefined>;
		add(paragraph.slice(at, match.index));
		at = match.index + match[0].length;
		if (strong !== undefined) {
			out.push(...textParts(strong, true));
			continue;
		}
		if (words !== undefined && target !== undefined) {
			const href = targetHref(target);
			add(href ? words : match[0], href ?? undefined);
			continue;
		}
		// Part of a longer word or of an address that can't be a link ("http://a.com"): words.
		if (/[\w@/.:+-]/.test(paragraph[match.index - 1] ?? "")) {
			add(match[0]);
			continue;
		}
		const shown = email ?? trimmed(url ?? bare ?? "");
		const href = email ? `mailto:${email}` : url ? shown : `https://${shown}`;
		add(shown, safeHref(href) ? href : undefined);
		add(match[0].slice(shown.length));
	}
	add(paragraph.slice(at));
	return out;
}

/**
 * A paragraph's lines, with its bulleted lists apart: lines starting with "- ".
 * Two or more such lines in a row are a list, and so is one when it is the
 * whole paragraph. A single "- " line among ordinary lines stays a line, as
 * typed: text written before lists were read keeps its look. `text` is the
 * segment's lines exactly as written; segments are joined by "\n".
 */
export type TextSegment = { kind: "lines"; text: string } | { kind: "list"; text: string; items: string[] };

/** A list item's line: "- " (spaces before it allowed), then words. */
export const LIST_ITEM = /^[ \t]*- +(?=\S)/;

export function textSegments(paragraph: string): TextSegment[] {
	const lines = paragraph.split("\n");
	const out: TextSegment[] = [];
	const addLines = (more: string[]) => {
		const last = out.at(-1);
		if (last?.kind === "lines") last.text += `\n${more.join("\n")}`;
		else out.push({ kind: "lines", text: more.join("\n") });
	};
	for (let i = 0; i < lines.length; ) {
		let j = i;
		while (j < lines.length && LIST_ITEM.test(lines[j])) j++;
		if (j === i) {
			addLines([lines[i]]);
			i++;
			continue;
		}
		const run = lines.slice(i, j);
		if (run.length >= 2 || run.length === lines.length) out.push({ kind: "list", text: run.join("\n"), items: run.map((line) => line.replace(LIST_ITEM, "")) });
		else addLines(run);
		i = j;
	}
	return out;
}

/** Query names only affiliate programs use (HighLevel's fp_ref and am_id, FirstPromoter, Impact, PartnerStack, ShareASale …). Plain `ref` is not one: many sites use it for other things. */
const AFFILIATE_NAMES = new Set(["fp_ref", "fpr", "am_id", "aff", "aff_id", "affid", "affiliate", "affiliate_id", "affiliateid", "irclickid", "ps_partner_key", "ps_xid", "sscid", "awc", "tap_a", "tap_s"]);

/** Whether an address is recognizably an affiliate link, by its query. */
export function isAffiliateLink(href: string): boolean {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return false;
	}
	for (const name of url.searchParams.keys()) if (AFFILIATE_NAMES.has(name.toLowerCase())) return true;
	return /(^|\.)(amzn\.to|amazon\.[a-z.]{2,6})$/.test(url.hostname) && (url.hostname.endsWith("amzn.to") || url.searchParams.has("tag"));
}

/**
 * A link's `rel`. To another site: `sponsored` when it is paid (its block says
 * so, or it is recognizably an affiliate link), which is what search engines
 * ask for, else `nofollow`, as for anything a page's writer adds. `follow`:
 * the site's own header and footer, whose ordinary links have neither. A paid
 * link keeps the referrer: some programs count a visit by it.
 */
export function linkRel(href: string, { paid = false, follow = false }: { paid?: boolean; follow?: boolean } = {}): string | undefined {
	if (!/^https:/i.test(href)) return undefined;
	if (paid || isAffiliateLink(href)) return "sponsored nofollow noopener";
	return follow ? "noopener noreferrer" : "noopener noreferrer nofollow";
}
