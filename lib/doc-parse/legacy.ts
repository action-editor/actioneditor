/**
 * Text from the old binary Office formats and RTF: Word 97–2003 (.doc),
 * PowerPoint 97–2003 (.ppt) and Rich Text (.rtf). Runs in a browser, Node and
 * Workers. Text only: no layout, pictures or formatting.
 *
 * .doc and .ppt are OLE compound files (read with cfb). A .doc keeps its text
 * in pieces the table stream's piece table points at ([MS-DOC] 2.8.35); a
 * .ppt keeps it in TextChars and TextBytes records ([MS-PPT] 2.9). Encrypted
 * files and Word 6/95 files are refused with what to do instead.
 */

type Bytes = ArrayBuffer | Uint8Array;

function toU8(bytes: Bytes): Uint8Array {
	return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/** cp1252's 0x80–0x9F; the rest of a single-byte piece is Latin-1. */
const CP1252_HIGH = [
	0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152,
	0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122,
	0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

function decodeCp1252(bytes: Uint8Array, start: number, end: number): string {
	let s = "";
	for (let i = start; i < end && i < bytes.length; i++) {
		const b = bytes[i]!;
		s += String.fromCharCode(b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80]! : b);
	}
	return s;
}

function decodeUtf16(bytes: Uint8Array, start: number, end: number): string {
	let s = "";
	for (let i = start; i + 1 < end && i + 1 < bytes.length; i += 2) {
		s += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
	}
	return s;
}

async function openCompound(bytes: Bytes, what: string) {
	const CFB = await import("cfb");
	let container: import("cfb").CFB$Container;
	try {
		container = CFB.parse(toU8(bytes));
	} catch {
		throw new Error(`This is not a readable ${what} file.`);
	}
	const stream = (name: string): Uint8Array | null => {
		const want = name.toLowerCase();
		const i = container.FullPaths.findIndex((p) => {
			const parts = p.replace(/\/$/, "").split("/");
			return parts.length === 2 && parts[1]!.toLowerCase() === want;
		});
		const content = i >= 0 ? container.FileIndex[i]?.content : null;
		if (!content || content.length === 0) return null;
		return content instanceof Uint8Array ? content : new Uint8Array(content as ArrayLike<number>);
	};
	return { stream };
}

const dv = (u8: Uint8Array) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

/* ── Word 97–2003 (.doc) ── */

/**
 * Word's control characters as plain text. Field codes (between 0x13 and
 * 0x14) are dropped and their shown result (0x14 to 0x15) kept.
 */
function cleanWordText(raw: string): string {
	let out = "";
	let depth = 0;
	const inCode: boolean[] = [];
	for (const ch of raw) {
		const c = ch.charCodeAt(0);
		if (c === 0x13) {
			depth++;
			inCode[depth] = true;
			continue;
		}
		if (c === 0x14) {
			if (depth > 0) inCode[depth] = false;
			continue;
		}
		if (c === 0x15) {
			if (depth > 0) depth--;
			continue;
		}
		if (depth > 0 && inCode[depth]) continue;
		if (c === 0x0d || c === 0x0b || c === 0x0c) out += "\n";
		else if (c === 0x07) {
			// A cell ends with 0x07; a second one in a row ends the table row.
			out = out.endsWith("\t") ? `${out.slice(0, -1)}\n` : `${out}\t`;
		} else if (c === 0x09) out += " ";
		else if (c === 0x1e) out += "-";
		else if (c === 0xa0) out += " ";
		else if (c < 0x20 || c === 0x1f) continue;
		else out += ch;
	}
	return out
		.split("\n")
		.map((line) => line.replace(/\t+$/, "").replace(/[ \t]+/g, (m) => (m.includes("\t") ? " | " : " ")).trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** The main text of a Word 97–2003 .doc. */
export async function docBytesToText(bytes: Bytes): Promise<string> {
	// Word also saves web pages and RTF under a .doc name.
	const head = decodeCp1252(toU8(bytes), 0, 512).replace(/^\uFEFF|^\u00EF\u00BB\u00BF/, "").trimStart();
	if (head.startsWith("{\\rtf")) return rtfToText(bytes);
	if (head.startsWith("<")) return htmlToText(new TextDecoder().decode(toU8(bytes)));
	const { stream } = await openCompound(bytes, "Word (.doc)");
	const word = stream("WordDocument");
	if (!word || word.length < 0x1aa) {
		throw new Error("This .doc has no Word document in it. Save it as .docx and add that instead.");
	}
	const w = dv(word);
	if (w.getUint16(0, true) !== 0xa5ec) {
		throw new Error("This .doc is not a Word 97–2003 file. Save it as .docx and add that instead.");
	}
	const nFib = w.getUint16(2, true);
	const flags = w.getUint16(0x0a, true);
	if (flags & 0x0100) {
		throw new Error("This .doc is password protected. Remove the password, or save it as .docx, and add it again.");
	}
	if (nFib < 0xc1) {
		throw new Error("This .doc is from Word 95 or older. Save it as .docx and add that instead.");
	}
	const table = stream(flags & 0x0200 ? "1Table" : "0Table");
	if (!table) throw new Error("This .doc is missing its table stream. Save it as .docx and add that instead.");

	const ccpText = w.getInt32(0x4c, true);
	const fcClx = w.getUint32(0x1a2, true);
	const lcbClx = w.getUint32(0x1a6, true);
	if (lcbClx === 0 || fcClx + lcbClx > table.length) {
		throw new Error("Could not find the text in this .doc. Save it as .docx and add that instead.");
	}
	const t = dv(table);
	let pos = fcClx;
	const end = fcClx + lcbClx;
	// Skip the Prc entries (formatting) to the piece table.
	while (pos < end && table[pos] === 0x01) {
		pos += 3 + t.getInt16(pos + 1, true);
	}
	if (table[pos] !== 0x02) {
		throw new Error("Could not find the text in this .doc. Save it as .docx and add that instead.");
	}
	const lcb = t.getUint32(pos + 1, true);
	const plc = pos + 5;
	const n = Math.floor((lcb - 4) / 12);
	let raw = "";
	for (let i = 0; i < n; i++) {
		const cpStart = t.getUint32(plc + i * 4, true);
		const cpEnd = t.getUint32(plc + (i + 1) * 4, true);
		if (cpStart >= ccpText) break;
		const count = Math.min(cpEnd, ccpText) - cpStart;
		if (count <= 0) continue;
		const pcd = plc + (n + 1) * 4 + i * 8;
		const fcValue = t.getUint32(pcd + 2, true);
		const compressed = (fcValue & 0x40000000) !== 0;
		const fc = fcValue & 0x3fffffff;
		raw += compressed
			? decodeCp1252(word, fc / 2, fc / 2 + count)
			: decodeUtf16(word, fc, fc + count * 2);
	}
	const text = cleanWordText(raw);
	if (!text) throw new Error("This .doc has no text in it.");
	return text;
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** A web page saved as .doc: its body text, a line per block. */
function htmlToText(html: string): string {
	const text = html
		.replace(/<(script|style|head|xml)\b[\s\S]*?<\/\1>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<\/(td|th)>/gi, " | ")
		.replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr)\b[^>]*>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
			if (e[0] === "#") {
				const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
				return Number.isFinite(code) ? String.fromCodePoint(code) : m;
			}
			return HTML_ENTITIES[e.toLowerCase()] ?? m;
		});
	const out = text
		.split("\n")
		.map((l) => l.replace(/\s+/g, " ").replace(/( \| )+$/, "").replace(/ \|$/, "").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!out) throw new Error("This .doc has no text in it.");
	return out;
}

/* ── PowerPoint 97–2003 (.ppt) ── */

const RT = {
	slideListWithText: 0x0ff0,
	slidePersistAtom: 0x03f3,
	textCharsAtom: 0x0fa0,
	textBytesAtom: 0x0fa8,
	slide: 0x03ee,
	mainMaster: 0x03f8,
	notes: 0x03f0,
} as const;

/** "Click to edit Master title style" and the like, left on placeholders. */
const PLACEHOLDER_TEXT = /^click to (edit|add)\b/i;

function cleanSlideText(s: string): string {
	return s
		.replace(/\r|\v/g, "\n")
		.split("")
		.filter((ch) => {
			const c = ch.charCodeAt(0);
			return c === 0x0a || c >= 0x20;
		})
		.join("")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)
		.join("\n");
}

/**
 * The text of a PowerPoint 97–2003 .ppt, slide by slide: the slide list's
 * text first (titles and placeholders, in slide order), then text boxes
 * drawn on slides that the list does not hold.
 */
export async function pptBytesToText(bytes: Bytes): Promise<string> {
	const { stream } = await openCompound(bytes, "PowerPoint (.ppt)");
	if (stream("EncryptedSummary")) {
		throw new Error("This .ppt is password protected. Remove the password, or save it as .pptx, and add it again.");
	}
	const doc = stream("PowerPoint Document");
	if (!doc) {
		throw new Error("This .ppt has no presentation in it. Save it as .pptx and add that instead.");
	}
	const d = dv(doc);
	const slides: string[][] = [];
	const drawn: string[] = [];
	const seen = new Set<string>();

	const textOf = (type: number, at: number, len: number): string =>
		cleanSlideText(
			type === RT.textCharsAtom ? decodeUtf16(doc, at, at + len) : decodeCp1252(doc, at, at + len),
		);

	type Where = "list" | "slide" | "skip" | "other";
	const walk = (start: number, end: number, where: Where, depth: number) => {
		let pos = start;
		while (pos + 8 <= end && depth < 32) {
			const verInst = d.getUint16(pos, true);
			const type = d.getUint16(pos + 2, true);
			const len = d.getUint32(pos + 4, true);
			const body = pos + 8;
			const next = body + len;
			if (next > end || next < body) break;
			const isContainer = (verInst & 0x0f) === 0x0f;
			const instance = verInst >> 4;
			if (isContainer) {
				let inner: Where = where;
				if (type === RT.slideListWithText) inner = instance === 0 ? "list" : "skip";
				else if (type === RT.slide && where !== "skip") inner = "slide";
				else if (type === RT.mainMaster || type === RT.notes) inner = "skip";
				walk(body, next, inner, depth + 1);
			} else if (where === "list" && type === RT.slidePersistAtom) {
				slides.push([]);
			} else if (type === RT.textCharsAtom || type === RT.textBytesAtom) {
				const text = textOf(type, body, len);
				if (text && !PLACEHOLDER_TEXT.test(text)) {
					if (where === "list") {
						if (slides.length === 0) slides.push([]);
						slides[slides.length - 1]!.push(text);
						for (const line of text.split("\n")) seen.add(line);
					} else if (where === "slide") {
						drawn.push(text);
					}
				}
			}
			pos = next;
		}
	};
	walk(0, doc.length, "other", 0);

	const parts: string[] = [];
	slides.forEach((lines, i) => {
		if (lines.length > 0) parts.push(`## Slide ${i + 1}\n${lines.join("\n")}`);
	});
	const extra = [...new Set(drawn.flatMap((t) => t.split("\n")).filter((line) => !seen.has(line)))];
	if (extra.length > 0) parts.push(`## Other text on slides\n${extra.join("\n")}`);
	const text = parts.join("\n\n").trim();
	if (!text) throw new Error("This .ppt has no text in it.");
	return text;
}

/* ── Rich Text (.rtf) ── */

/** Groups whose text is not part of the document's body. */
const RTF_SKIP = new Set([
	"fonttbl",
	"colortbl",
	"stylesheet",
	"info",
	"pict",
	"object",
	"header",
	"headerl",
	"headerr",
	"headerf",
	"footer",
	"footerl",
	"footerr",
	"footerf",
	"listtable",
	"listoverridetable",
	"rsidtbl",
	"generator",
	"xmlnstbl",
	"themedata",
	"colorschememapping",
	"latentstyles",
	"datastore",
	"filetbl",
	"revtbl",
	"fldinst",
]);

const RTF_SPECIAL: Record<string, string> = {
	par: "\n",
	line: "\n",
	sect: "\n\n",
	page: "\n\n",
	row: "\n",
	cell: " | ",
	tab: "\t",
	emdash: "—",
	endash: "–",
	bullet: "•",
	lquote: "‘",
	rquote: "’",
	ldblquote: "“",
	rdblquote: "”",
	emspace: " ",
	enspace: " ",
	qmspace: " ",
	"~": " ",
	"-": "",
	_: "-",
};

/** The text of an .rtf file: body text, with tables as " | " rows. */
export function rtfToText(input: string | Bytes): string {
	const src = typeof input === "string" ? input : decodeCp1252(toU8(input), 0, toU8(input).byteLength);
	if (!src.trimStart().startsWith("{\\rtf")) throw new Error("This is not an RTF file.");
	const out: string[] = [];
	// Per group: skipping its text, and how many characters follow a \u.
	const stack: Array<{ skip: boolean; uc: number }> = [];
	let skip = false;
	let uc = 1;
	let pendingSkip = 0;
	let i = 0;
	const emit = (s: string) => {
		if (pendingSkip > 0) {
			const drop = Math.min(pendingSkip, s.length);
			pendingSkip -= drop;
			s = s.slice(drop);
		}
		if (!skip && s) out.push(s);
	};
	while (i < src.length) {
		const ch = src[i]!;
		if (ch === "{") {
			stack.push({ skip, uc });
			i++;
			continue;
		}
		if (ch === "}") {
			const prev = stack.pop();
			if (prev) {
				skip = prev.skip;
				uc = prev.uc;
			}
			pendingSkip = 0;
			i++;
			continue;
		}
		if (ch === "\\") {
			const nextCh = src[i + 1] ?? "";
			if (nextCh === "\\" || nextCh === "{" || nextCh === "}") {
				emit(nextCh);
				i += 2;
				continue;
			}
			if (nextCh === "'") {
				const hex = src.slice(i + 2, i + 4);
				const code = Number.parseInt(hex, 16);
				if (!Number.isNaN(code)) {
					if (pendingSkip > 0) pendingSkip--;
					else emit(String.fromCharCode(code >= 0x80 && code <= 0x9f ? CP1252_HIGH[code - 0x80]! : code));
				}
				i += 4;
				continue;
			}
			if (nextCh === "*") {
				skip = true;
				i += 2;
				continue;
			}
			const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(src.slice(i, i + 64));
			if (!m) {
				// A control symbol: \~ \- \_ and the like.
				const special = RTF_SPECIAL[nextCh];
				if (special !== undefined) emit(special);
				i += 2;
				continue;
			}
			const word = m[1]!;
			const param = m[2] !== undefined ? Number(m[2]) : null;
			i += m[0].length;
			if (RTF_SKIP.has(word)) {
				skip = true;
				continue;
			}
			if (word === "uc" && param !== null) {
				uc = param;
				continue;
			}
			if (word === "u" && param !== null) {
				emit(String.fromCharCode(param < 0 ? param + 65536 : param));
				pendingSkip = uc;
				continue;
			}
			if (word === "bin" && param !== null) {
				i += param;
				continue;
			}
			const special = RTF_SPECIAL[word];
			if (special !== undefined) emit(special);
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			i++;
			continue;
		}
		emit(ch);
		i++;
	}
	return out
		.join("")
		.split("\n")
		.map((l) => l.replace(/[ \t]+/g, " ").replace(/( \| )+$/, "").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
