/**
 * The text block's words (plain text, lib/pages/links.ts) to and from the
 * document the rich text box edits (components/pages/rich-text-field.tsx, a
 * Tiptap editor: paragraphs, line breaks, bulleted lists, bold and links,
 * nothing else). Pure, so tests run it without a browser. Nothing here is
 * HTML: the box saves the same plain text the textarea did.
 *
 * Lossless for what the person did not touch: each paragraph or list keeps the
 * text it was read from (`src`), what came after it (`gap`: blank lines, or
 * the one line break between a paragraph's lines and its list) and its place
 * (`at`), and is written back as it was unless its content or its neighbour
 * changed. A changed one is written in the syntax the page reads: `**bold**`,
 * `[words](address)`, an address whose words are the address itself as the
 * address alone, and "- " before each item of a list.
 */

import { FOUND, LIST_ITEM, targetHref, textSegments } from "./links";

/**
 * A paragraph as it was written, read the way the page reads it (lib/pages/links.ts
 * textParts): words as typed, `**bold**`, and `[words](address)` links. Joining the
 * tokens back gives the paragraph exactly. Addresses written bare stay words: they are
 * links when drawn, as typed. Here, not in links.ts, so public pages don't carry it.
 */
export type TextToken = { text: string } | { bold: TextToken[] } | { words: string; target: string };

export function textTokens(paragraph: string): TextToken[] {
	const out: TextToken[] = [];
	const add = (text: string) => {
		if (!text) return;
		const last = out.at(-1);
		if (last && "text" in last) last.text += text;
		else out.push({ text });
	};
	let at = 0;
	for (const match of paragraph.matchAll(FOUND)) {
		const { words, target, bold: strong } = match.groups as Record<string, string | undefined>;
		add(paragraph.slice(at, match.index));
		at = match.index + match[0].length;
		if (strong !== undefined) out.push({ bold: textTokens(strong) });
		else if (words !== undefined && target !== undefined && targetHref(target)) out.push({ words, target });
		else add(match[0]);
	}
	add(paragraph.slice(at));
	return out;
}

/** Whether `[words](address)` with this address is a link when drawn (else it shows as typed). */
export function isLinkTarget(raw: string): boolean {
	return targetHref(raw) !== null;
}

export interface RichMark {
	type: string;
	attrs?: Record<string, unknown>;
}

export interface RichNode {
	type: string;
	attrs?: Record<string, unknown>;
	content?: RichNode[];
	text?: string;
	marks?: RichMark[];
}

/** What splits paragraphs, as the text block's view splits them. */
const GAP = /(\n\s*\n)/;

function inline(tokens: TextToken[], marks: RichMark[], out: RichNode[]): void {
	const push = (text: string, with_: RichMark[]) => {
		// Line breaks inside a paragraph are hard breaks.
		text.split("\n").forEach((line, i) => {
			if (i > 0) out.push({ type: "hardBreak" });
			if (line) out.push(with_.length ? { type: "text", text: line, marks: with_ } : { type: "text", text: line });
		});
	};
	for (const token of tokens) {
		if ("bold" in token) inline(token.bold, [...marks, { type: "bold" }], out);
		else if ("words" in token) push(token.words, [...marks, { type: "link", attrs: { href: token.target } }]);
		else push(token.text, marks);
	}
}

function paragraphContent(source: string): RichNode[] {
	const out: RichNode[] = [];
	inline(textTokens(source), [], out);
	return out;
}

function listContent(source: string): RichNode[] {
	return source.split("\n").map((line) => {
		const content = paragraphContent(line.replace(LIST_ITEM, ""));
		return { type: "listItem", content: [{ type: "paragraph", ...(content.length ? { content } : {}) }] };
	});
}

/** One paragraph's lines or one list as the box's node, from its text as written. */
function segmentNode(kind: "lines" | "list", source: string, attrs: Record<string, unknown>): RichNode {
	if (kind === "list") return { type: "bulletList", attrs, content: listContent(source) };
	const content = paragraphContent(source);
	return { type: "paragraph", attrs, ...(content.length ? { content } : {}) };
}

/** The plain text as the box's document. */
export function textToDoc(text: string): RichNode {
	const pieces = text.split(GAP);
	const content: RichNode[] = [];
	for (let i = 0; i < pieces.length; i += 2) {
		const segments = textSegments(pieces[i]);
		segments.forEach((segment, n) => {
			const gap = n < segments.length - 1 ? "\n" : (pieces[i + 1] ?? null);
			content.push(segmentNode(segment.kind, segment.text, { src: segment.text, gap, at: content.length }));
		});
	}
	return { type: "doc", content };
}

interface Run {
	text: string;
	bold: boolean;
	href: string | null;
}

/** One line (between hard breaks) of a paragraph, written in the page's syntax. */
function writeLine(runs: Run[]): string {
	// Links first: consecutive runs with the same address are one link.
	type Piece = { text: string; bold: boolean };
	const pieces: Piece[] = [];
	for (let i = 0; i < runs.length; ) {
		const run = runs[i];
		if (!run.href) {
			pieces.push({ text: run.text, bold: run.bold });
			i++;
			continue;
		}
		let j = i;
		let words = "";
		let allBold = true;
		while (j < runs.length && runs[j].href === run.href) {
			words += runs[j].text;
			allBold &&= runs[j].bold;
			j++;
		}
		const href = run.href;
		let text: string;
		if (words === href && /^https:\/\//i.test(href)) text = words; // shown as typed, a link when drawn
		else if (isLinkTarget(href) && !/[[\]\n]/.test(words) && words.length <= 200 && words.trim()) text = `[${words}](${href})`;
		else text = words; // an address the page can't link to: the words alone
		pieces.push({ text, bold: allBold });
		i = j;
	}
	// Then bold: consecutive bold pieces in one **…**, with spaces at its edges outside it.
	let out = "";
	for (let i = 0; i < pieces.length; ) {
		if (!pieces[i].bold) {
			out += pieces[i].text;
			i++;
			continue;
		}
		let inner = "";
		while (i < pieces.length && pieces[i].bold) inner += pieces[i++].text;
		const lead = /^\s*/.exec(inner)?.[0] ?? "";
		const trail = /\s*$/.exec(inner)?.[0] ?? "";
		const core = inner.slice(lead.length, inner.length - trail.length);
		out += core ? `${lead}**${core}**${trail}` : inner;
	}
	return out;
}

function writeParagraph(content: readonly RichNode[] | undefined): string {
	const lines: Run[][] = [[]];
	for (const node of content ?? []) {
		if (node.type === "hardBreak") {
			lines.push([]);
			continue;
		}
		if (node.type !== "text" || !node.text) continue;
		const marks = node.marks ?? [];
		const link = marks.find((m) => m.type === "link");
		const href = typeof link?.attrs?.href === "string" ? link.attrs.href : null;
		lines[lines.length - 1].push({ text: node.text, bold: marks.some((m) => m.type === "bold"), href });
	}
	return lines.map(writeLine).join("\n");
}

/** A list's items, nested ones included (the page draws one level), as "- " lines. Empty items are left out. */
function writeList(list: RichNode): string {
	const items: string[] = [];
	const walk = (node: RichNode) => {
		for (const item of node.content ?? []) {
			if (item.type !== "listItem") continue;
			// An item's own line breaks and paragraphs would end it: one line, joined by spaces.
			const words = (item.content ?? [])
				.filter((c) => c.type === "paragraph")
				.map((c) => writeParagraph(c.content).replace(/\s*\n\s*/g, " ").trim())
				.filter(Boolean)
				.join(" ");
			if (words) items.push(`- ${words}`);
			for (const nested of item.content ?? []) if (nested.type === "bulletList") walk(nested);
		}
	};
	walk(list);
	return items.join("\n");
}

function writeNode(node: RichNode): string {
	return node.type === "bulletList" ? writeList(node) : writeParagraph(node.content);
}

/** The box's document as the plain text the text block stores. */
export function docToText(doc: RichNode): string {
	const nodes = (doc.content ?? []).filter((n) => n.type === "paragraph" || n.type === "bulletList");
	const kept = nodes.map((node) => {
		const written = writeNode(node);
		const src = typeof node.attrs?.src === "string" ? node.attrs.src : null;
		const kind = node.type === "bulletList" ? "list" : "lines";
		// Untouched: as it was read, character for character.
		const same = src !== null && writeNode(segmentNode(kind, src, {})) === written;
		return { node, text: same ? (src as string) : written, same, isNew: src === null };
	});
	let out = "";
	let previous: (typeof kept)[number] | null = null;
	for (const entry of kept) {
		// A new empty paragraph (Enter pressed twice) or an emptied list adds nothing.
		if (!entry.text && (entry.isNew || entry.node.type === "bulletList")) continue;
		if (previous) {
			const gap = previous.node.attrs?.gap;
			const at = previous.node.attrs?.at;
			// A blank line keeps each one apart. The single line break between a paragraph's
			// lines and its list only between the two it was read between, both untouched.
			const neighbours = typeof at === "number" && entry.node.attrs?.at === at + 1 && previous.same && entry.same;
			out += typeof gap === "string" && (/^\n\s*\n$/.test(gap) || (gap === "\n" && neighbours)) ? gap : "\n\n";
		}
		out += entry.text;
		previous = entry;
	}
	return out;
}
