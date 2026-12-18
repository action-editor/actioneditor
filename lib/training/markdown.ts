/**
 * Lesson text: a small Markdown subset
 * parsed to plain data, which components/training/LessonBody.tsx draws as
 * React elements. Never HTML: a site owner's lesson cannot put markup or
 * script on a member's page, and links only take safe addresses.
 *
 * Blocks: `#`–`###` headings, paragraphs, `-`/`*` and `1.` lists, `>` quotes,
 * fenced code, `---` rules, `![alt](url)` images on their own line, and a bare
 * YouTube, Vimeo or video-file link on its own line (an embedded player).
 * Inline: **bold**, *italic*, `code`, [text](url) and bare https links.
 *
 * Pure and browser-safe.
 */

export type Inline =
	| { t: "text"; v: string }
	| { t: "strong"; c: Inline[] }
	| { t: "em"; c: Inline[] }
	| { t: "code"; v: string }
	| { t: "link"; href: string; c: Inline[] };

export type Embed = { kind: "youtube" | "vimeo"; id: string } | { kind: "file"; url: string };

export type Block =
	| { t: "heading"; level: 1 | 2 | 3; c: Inline[] }
	| { t: "p"; c: Inline[] }
	| { t: "list"; ordered: boolean; items: Inline[][] }
	| { t: "quote"; c: Inline[] }
	| { t: "code"; v: string }
	| { t: "rule" }
	| { t: "image"; src: string; alt: string }
	| { t: "embed"; embed: Embed };

/**
 * A link or image address a lesson may use: https, http, mailto, or a path on
 * this site. Anything else (javascript:, data:, …) is refused: null.
 */
export function safeUrl(raw: string, kind: "link" | "image" = "link"): string | null {
	const url = raw.trim();
	if (!url || /[\s<>"]/.test(url)) return null;
	if (url.startsWith("/") && !url.startsWith("//")) return url;
	if (url.startsWith("#") && kind === "link") return url;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const ok = kind === "image" ? ["https:", "http:"] : ["https:", "http:", "mailto:"];
	return ok.includes(parsed.protocol) ? parsed.toString() : null;
}

const VIDEO_FILE = /\.(mp4|webm|mov|m4v)(\?.*)?$/i;

/** A YouTube or Vimeo watch link, or a link to a video file, as something to embed. Null for anything else. */
export function embedFor(raw: string): Embed | null {
	const url = safeUrl(raw);
	if (!url || !/^https?:/.test(url)) return null;
	const u = new URL(url);
	const host = u.hostname.replace(/^www\.|^m\./, "");
	const idOk = (id: string | null | undefined) => (id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null);
	if (host === "youtube.com" || host === "youtube-nocookie.com") {
		const id = idOk(u.searchParams.get("v")) ?? idOk(u.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1]);
		return id ? { kind: "youtube", id } : null;
	}
	if (host === "youtu.be") {
		const id = idOk(u.pathname.slice(1).split("/")[0]);
		return id ? { kind: "youtube", id } : null;
	}
	if (host === "vimeo.com" || host === "player.vimeo.com") {
		const id = u.pathname.match(/(?:^|\/)(\d{5,12})(?:\/|$)/)?.[1];
		return id ? { kind: "vimeo", id } : null;
	}
	if (VIDEO_FILE.test(u.pathname)) return { kind: "file", url };
	return null;
}

/** The player address of an embed. */
export function embedSrc(embed: Embed): string {
	if (embed.kind === "file") return embed.url;
	return embed.kind === "youtube" ? `https://www.youtube-nocookie.com/embed/${embed.id}` : `https://player.vimeo.com/video/${embed.id}`;
}

export function parseInline(text: string): Inline[] {
	const out: Inline[] = [];
	let buf = "";
	const flush = () => {
		if (buf) out.push({ t: "text", v: buf });
		buf = "";
	};
	let i = 0;
	while (i < text.length) {
		const rest = text.slice(i);
		let m: RegExpMatchArray | null;
		if ((m = rest.match(/^`([^`]+)`/))) {
			flush();
			out.push({ t: "code", v: m[1] });
			i += m[0].length;
			continue;
		}
		if ((m = rest.match(/^\*\*(.+?)\*\*/))) {
			flush();
			out.push({ t: "strong", c: parseInline(m[1]) });
			i += m[0].length;
			continue;
		}
		if ((m = rest.match(/^\*([^*\s][^*]*?)\*/)) || (m = rest.match(/^_([^_\s][^_]*?)_(?![A-Za-z0-9])/))) {
			flush();
			out.push({ t: "em", c: parseInline(m[1]) });
			i += m[0].length;
			continue;
		}
		if ((m = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/))) {
			const href = safeUrl(m[2]);
			flush();
			if (href) out.push({ t: "link", href, c: parseInline(m[1]) });
			else out.push(...parseInline(m[1]));
			i += m[0].length;
			continue;
		}
		if ((m = rest.match(/^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/)) && (i === 0 || /\s|\(/.test(text[i - 1]))) {
			const href = safeUrl(m[0]);
			if (href) {
				flush();
				out.push({ t: "link", href, c: [{ t: "text", v: m[0] }] });
				i += m[0].length;
				continue;
			}
		}
		buf += text[i];
		i += 1;
	}
	flush();
	return out;
}

/** The whole lesson text as blocks. */
export function parseLessonMarkdown(markdown: string): Block[] {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const blocks: Block[] = [];
	let para: string[] = [];
	const endPara = () => {
		if (para.length) blocks.push({ t: "p", c: parseInline(para.join(" ")) });
		para = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (trimmed.startsWith("```")) {
			endPara();
			const code: string[] = [];
			i += 1;
			while (i < lines.length && !lines[i].trim().startsWith("```")) {
				code.push(lines[i]);
				i += 1;
			}
			blocks.push({ t: "code", v: code.join("\n") });
			continue;
		}
		if (!trimmed) {
			endPara();
			continue;
		}
		let m: RegExpMatchArray | null;
		if ((m = trimmed.match(/^(#{1,3})\s+(.+)$/))) {
			endPara();
			blocks.push({ t: "heading", level: m[1].length as 1 | 2 | 3, c: parseInline(m[2]) });
			continue;
		}
		if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
			endPara();
			blocks.push({ t: "rule" });
			continue;
		}
		if ((m = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/))) {
			endPara();
			const src = safeUrl(m[2], "image");
			if (src) blocks.push({ t: "image", src, alt: m[1] });
			continue;
		}
		if (/^https?:\/\/\S+$/.test(trimmed) && !para.length) {
			const embed = embedFor(trimmed);
			if (embed) {
				blocks.push({ t: "embed", embed });
				continue;
			}
		}
		if (trimmed.startsWith(">")) {
			endPara();
			const quote: string[] = [];
			while (i < lines.length && lines[i].trim().startsWith(">")) {
				quote.push(lines[i].trim().replace(/^>\s?/, ""));
				i += 1;
			}
			i -= 1;
			blocks.push({ t: "quote", c: parseInline(quote.join(" ")) });
			continue;
		}
		const bullet = /^[-*]\s+(.+)$/;
		const numbered = /^\d+[.)]\s+(.+)$/;
		if (bullet.test(trimmed) || numbered.test(trimmed)) {
			endPara();
			const ordered = numbered.test(trimmed);
			const pattern = ordered ? numbered : bullet;
			const items: Inline[][] = [];
			while (i < lines.length && pattern.test(lines[i].trim())) {
				items.push(parseInline(lines[i].trim().replace(pattern, "$1")));
				i += 1;
			}
			i -= 1;
			blocks.push({ t: "list", ordered, items });
			continue;
		}
		para.push(trimmed);
	}
	endPara();
	return blocks;
}

/** Plain words of the text, for a summary or a search snippet. */
export function markdownPlainText(markdown: string): string {
	const words = (c: Inline[]): string =>
		c.map((x) => (x.t === "text" || x.t === "code" ? x.v : words(x.c))).join("");
	return parseLessonMarkdown(markdown)
		.map((b) => {
			if (b.t === "heading" || b.t === "p" || b.t === "quote") return words(b.c);
			if (b.t === "list") return b.items.map(words).join(" ");
			if (b.t === "code") return b.v;
			return "";
		})
		.filter(Boolean)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}
