/**
 * lib/media/search/english-text.ts — PostgreSQL's text search as
 * search_moments (captions, the `english` configuration) and
 * search_text_regions (on-screen text, `simple`) run it, in code: the
 * default parser's tokens, to_tsvector's lexemes and positions (stop words
 * keep their place), websearch_to_tsquery, the @@ match, ts_rank_cd and
 * ts_headline (PostgreSQL 14 and later: wparser_def.c, ts_parse.c, tsrank.c,
 * tsquery.c, tsquery_cleanup.c, tsvector_op.c). The records' caption and
 * on-screen text matchers (records.ts) run these on a frame's text, so a
 * file answered from records matches, ranks and shows the moments its rows
 * would.
 *
 * The parser here knows words, hyphenated words and their parts, numbers,
 * hosts, file paths, e-mail addresses and URLs; it does not know tags, XML
 * entities, IP addresses, ports or non-ASCII digits, which split into words
 * here. Checked offline against PostgreSQL 18.6 (PGlite 0.5.12; production
 * runs 17, whose text search code these paths share) over a capture's
 * captions, its on-screen text and its search queries, and over synthetic
 * edge cases;
 * test/source-store-reach-read.test.ts
 * holds fixed cases. Pure.
 */

import { foldApostrophes } from "@/lib/linking/text";
import { ftsTokens } from "@/lib/source/store/store/text";
import type { WordsFilter } from "@/lib/source/store/store/types";
import { ENGLISH_STOP, englishStem } from "./english-stem";

/** A token as the parser names it, grouped by how to_tsvector and ts_headline treat it. */
type Kind =
	/** asciiword, word, hword_asciipart, hword_part: the english dictionary. */
	| "word"
	/** numword, hword_numpart, host, file, email, url_path: the simple dictionary. */
	| "plain"
	/** uint, int, float, sfloat, version: simple, and never a headline's last word. */
	| "number"
	/** asciihword, hword, numhword, url: the whole before its parts; not shown in a headline. */
	| "whole"
	/** protocol: no dictionary, no position. */
	| "protocol"
	/** blank: spaces and punctuation. */
	| "blank";

/** search_moments reads captions with `english` (stems, stop words); search_text_regions reads on-screen text with `simple` (lower case only). */
export type TextConfig = "english" | "simple";

export interface TextToken {
	kind: Kind;
	text: string;
	/** What to_tsvector keeps of it: null for a stop word, a blank or a protocol. */
	lexeme: string | null;
	/** Its position (1, 2, …); 0 for a blank or a protocol. A stop word has one. */
	pos: number;
}

/** A text as to_tsvector('english') reads it: its tokens and each lexeme's positions. */
export interface TsDoc {
	tokens: TextToken[];
	vector: Map<string, number[]>;
}

export type TsQuery =
	| { op: "lex"; lexeme: string }
	| { op: "not"; arg: TsQuery }
	| { op: "and" | "or"; left: TsQuery; right: TsQuery }
	| { op: "phrase"; left: TsQuery; right: TsQuery; distance: number };

// ─── The parser ──────────────────────────────────────────────────────────────

const LETTER = /\p{L}/u;
const SPACE = /\s/u;
const isLetter = (ch: string | undefined): boolean => ch !== undefined && LETTER.test(ch);
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";
const isAlnum = (ch: string | undefined): boolean => isDigit(ch) || isLetter(ch);
const isAsciiLetter = (ch: string | undefined): boolean => ch !== undefined && /^[A-Za-z]$/.test(ch);
const isAsciiAlnum = (ch: string | undefined): boolean => isDigit(ch) || isAsciiLetter(ch);

/** Characters a URL path holds (wparser_def.c p_isurlchar). */
function isUrlChar(ch: string | undefined): boolean {
	if (ch === undefined || ch.length !== 1) return false;
	const code = ch.charCodeAt(0);
	return code > 0x20 && code < 0x7f && !'"<>\\^`{|}'.includes(ch);
}

function runEnd(c: readonly string[], i: number): number {
	let j = i;
	while (j < c.length && isAlnum(c[j])) j++;
	return j;
}

function some(c: readonly string[], i: number, j: number, test: (ch: string) => boolean): boolean {
	for (let k = i; k < j; k++) if (test(c[k])) return true;
	return false;
}

/** The end of `letters://` at i, or -1. */
function protocolEnd(c: readonly string[], i: number): number {
	let j = i;
	while (isAsciiLetter(c[j])) j++;
	return j > i && c[j] === ":" && c[j + 1] === "/" && c[j + 2] === "/" ? j + 3 : -1;
}

/**
 * The end of a host name at i, or -1: labels of letters, digits and inner
 * hyphens joined by dots, two at least, the last starting with two or more
 * letters that no letter or digit follows ("foo.bar-baz" is the host
 * foo.bar; "ab.cd.ab9" is the host ab.cd).
 */
function hostEnd(c: readonly string[], i: number): number {
	const starts: number[] = [];
	let j = i;
	for (;;) {
		if (!isAsciiAlnum(c[j])) break;
		let k = j;
		while (isAsciiAlnum(c[k]) || c[k] === "-") k++;
		while (k > j && c[k - 1] === "-") k--;
		starts.push(j);
		if (c[k] === "." && isAsciiAlnum(c[k + 1])) {
			j = k + 1;
			continue;
		}
		break;
	}
	for (let n = starts.length - 1; n >= 1; n--) {
		let t = starts[n];
		while (isAsciiLetter(c[t])) t++;
		if (t - starts[n] >= 2 && !isAlnum(c[t])) return t;
	}
	return -1;
}

/** The end of an e-mail address at i, or -1. */
function emailEnd(c: readonly string[], i: number): number {
	let j = i;
	while (isAsciiAlnum(c[j]) || c[j] === "." || c[j] === "_" || c[j] === "-") j++;
	if (j === i || c[j] !== "@" || !isAsciiAlnum(c[j - 1])) return -1;
	return hostEnd(c, j + 1);
}

/** The end of path segments (letters, digits, _ and inner -) joined by dots or slashes, from j. */
function segmentsEnd(c: readonly string[], j: number): number {
	const segment = (from: number) => {
		let k = from;
		while (isAsciiAlnum(c[k]) || c[k] === "_" || c[k] === "-") k++;
		while (k > from && c[k - 1] === "-") k--;
		return k;
	};
	let k = segment(j);
	while ((c[k] === "." || c[k] === "/") && (isAsciiAlnum(c[k + 1]) || c[k + 1] === "_")) k = segment(k + 1);
	return k;
}

/** The end of a file path at i (segments joined by dots or slashes, or a leading slash), or -1. */
function fileEnd(c: readonly string[], i: number): number {
	const rooted = c[i] === "/";
	const j = rooted ? i + 1 : i;
	if (!isAsciiAlnum(c[j])) return -1;
	const end = segmentsEnd(c, j);
	return rooted || some(c, j, end, (x) => x === "." || x === "/") ? end : -1;
}

/** The end of a decimal, a version (1.2.3) or a scientific number (1e5) at i, or -1 (plain digits are a word's business). */
function numberEnd(c: readonly string[], i: number): number {
	let j = i;
	while (isDigit(c[j])) j++;
	if (j === i) return -1;
	let k = j;
	if (c[k] === "." && isDigit(c[k + 1])) {
		k += 1;
		while (isDigit(c[k])) k++;
	}
	if ((c[k] === "e" || c[k] === "E") && (isDigit(c[k + 1]) || ((c[k + 1] === "+" || c[k + 1] === "-") && isDigit(c[k + 2])))) {
		let e = k + (isDigit(c[k + 1]) ? 1 : 2);
		while (isDigit(c[e])) e++;
		if (!isAlnum(c[e])) return e;
	}
	if (k > j) {
		// 1.2.3: a version.
		while (c[k] === "." && isDigit(c[k + 1])) {
			k += 1;
			while (isDigit(c[k])) k++;
		}
		return k;
	}
	return -1;
}

/** A token's lexeme: english roots a word (english_stem) and drops a stop word; everything else is lower case (simple). */
function lexemeOf(text: string, dictionary: boolean, config: TextConfig): string | null {
	const lower = text.toLowerCase();
	if (!dictionary || config === "simple") return lower;
	if (ENGLISH_STOP.has(lower)) return null;
	return englishStem(lower);
}

/**
 * A text's tokens as PostgreSQL's default parser gives them to a
 * configuration, blanks included, each word with its lexeme and position:
 * a hyphenated word is itself and then its parts ("close-up": close-up,
 * close, up), an apostrophe splits ("man's": man, s), a number keeps its
 * sign ("-19"), and a stop word holds a position with no lexeme.
 */
export function textTokens(text: string, config: TextConfig = "english"): TextToken[] {
	const c = Array.from(text);
	const out: TextToken[] = [];
	let pos = 0;
	let blank = "";
	const flush = () => {
		if (blank) out.push({ kind: "blank", text: blank, lexeme: null, pos: 0 });
		blank = "";
	};
	const add = (kind: Exclude<Kind, "blank" | "protocol">, from: number, to: number, dictionary: boolean) => {
		flush();
		pos += 1;
		const t = c.slice(from, to).join("");
		out.push({ kind, text: t, lexeme: lexemeOf(t, dictionary, config), pos });
	};
	/** A host at i, or a URL (itself, its host, its path): where it ends, or -1. */
	const host = (i: number): number => {
		const h = hostEnd(c, i);
		if (h < 0) return -1;
		if (c[h] === "/" && isUrlChar(c[h + 1])) {
			let u = h + 1;
			while (isUrlChar(c[u])) u++;
			add("whole", i, u, false);
			add("plain", i, h, false);
			add("plain", h, u, false);
			return u;
		}
		add("plain", i, h, false);
		return h;
	};
	let i = 0;
	while (i < c.length) {
		const ch = c[i];
		// ".." straight after a word, before a space or the end ("wait.. what"), and "../up": a path.
		if (ch === "." && c[i + 1] === "." && isAlnum(c[i - 1])) {
			if (c[i + 2] === undefined || SPACE.test(c[i + 2])) {
				add("plain", i, i + 2, false);
				i += 2;
				continue;
			}
			if (c[i + 2] === "/" && isAsciiAlnum(c[i + 3])) {
				const j = segmentsEnd(c, i + 3);
				add("plain", i, j, false);
				i = j;
				continue;
			}
		}
		// A sign before digits: -19, +1, -1.5.
		if ((ch === "-" || ch === "+") && isDigit(c[i + 1])) {
			let j = i + 1;
			while (isDigit(c[j])) j++;
			if (c[j] === "." && isDigit(c[j + 1])) {
				j += 1;
				while (isDigit(c[j])) j++;
			}
			add("number", i, j, false);
			i = j;
			continue;
		}
		if (ch === "/" && isAsciiAlnum(c[i + 1])) {
			const j = fileEnd(c, i);
			if (j > i) {
				add("plain", i, j, false);
				i = j;
				continue;
			}
		}
		if (isLetter(ch)) {
			const p = protocolEnd(c, i);
			if (p > 0) {
				flush();
				out.push({ kind: "protocol", text: c.slice(i, p).join(""), lexeme: null, pos: 0 });
				i = p;
				continue;
			}
			const e = emailEnd(c, i);
			if (e > 0) {
				add("plain", i, e, false);
				i = e;
				continue;
			}
			const h = host(i);
			if (h > 0) {
				i = h;
				continue;
			}
			const f = fileEnd(c, i);
			if (f > 0) {
				add("plain", i, f, false);
				i = f;
				continue;
			}
		}
		if (isDigit(ch)) {
			// 12.pm, 1.ab: a host. 24/7, 99a.9: a path (1.5 and 3.5x are numbers).
			const h = host(i);
			if (h > 0) {
				i = h;
				continue;
			}
			const r = runEnd(c, i);
			if ((c[r] === "/" || (c[r] === "." && some(c, i, r, isLetter))) && (isAsciiAlnum(c[r + 1]) || c[r + 1] === "_")) {
				const f = fileEnd(c, i);
				if (f > 0) {
					add("plain", i, f, false);
					i = f;
					continue;
				}
			}
			const n = numberEnd(c, i);
			if (n > 0) {
				add("number", i, n, false);
				i = n;
				continue;
			}
		}
		if (isAlnum(ch)) {
			const first = runEnd(c, i);
			const parts: Array<[number, number]> = [[i, first]];
			let j = first;
			if (some(c, i, first, isLetter)) {
				// A hyphenated word: each part after a hyphen holds a letter ("x-1" is x and -1).
				while (c[j] === "-" && isAlnum(c[j + 1])) {
					const k = runEnd(c, j + 1);
					if (!some(c, j + 1, k, isLetter)) break;
					parts.push([j + 1, k]);
					j = k;
				}
			}
			const digits = (from: number, to: number) => some(c, from, to, isDigit);
			if (parts.length > 1) {
				add("whole", i, j, !digits(i, j));
				for (const [from, to] of parts) {
					if (from > i) blank = c[from - 1];
					add(digits(from, to) ? "plain" : "word", from, to, !digits(from, to));
				}
			} else if (!some(c, i, first, isLetter)) {
				add("number", i, first, false);
			} else {
				add(digits(i, first) ? "plain" : "word", i, first, !digits(i, first));
			}
			i = j;
			continue;
		}
		blank += ch;
		i += 1;
	}
	flush();
	return out;
}

/** A text's tokens and to_tsvector(config, text): each lexeme's positions, ascending. */
export function tsDoc(text: string, config: TextConfig = "english"): TsDoc {
	const tokens = textTokens(text, config);
	const vector = new Map<string, number[]>();
	for (const t of tokens) {
		if (t.lexeme === null) continue;
		const at = vector.get(t.lexeme);
		if (!at) vector.set(t.lexeme, [t.pos]);
		else if (at.length < 256 && at[at.length - 1] !== t.pos) at.push(t.pos);
	}
	return { tokens, vector };
}

/** to_tsvector's text form ('lexeme':1,4 …, lexemes in order), for checks. */
export function vectorText(doc: TsDoc): string {
	return [...doc.vector.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([lexeme, at]) => `'${lexeme.replace(/'/g, "''")}':${at.join(",")}`)
		.join(" ");
}

// ─── websearch_to_tsquery ────────────────────────────────────────────────────

type Postfix = { t: "lex"; lexeme: string } | { t: "stop" } | { t: "op"; op: "and" | "or" | "not" | "phrase"; distance: number };
type Item = { t: "value"; text: string; negated: boolean } | { t: "op"; op: "and" | "or" | "not" };
type Node = TsQuery | { op: "stop" };

const PRIORITY = { or: 1, and: 2, phrase: 3, not: 4 } as const;
const isQueryOperator = (ch: string) => "!&|()<".includes(ch);

/** `or` as websearch reads it (tsquery.c parse_or_operator): its own word, with something after it. */
function orAt(c: readonly string[], i: number): boolean {
	if ((c[i] ?? "").toLowerCase() !== "o" || (c[i + 1] ?? "").toLowerCase() !== "r") return false;
	const next = c[i + 2];
	if (next === undefined || next === "-" || next === "_" || isAlnum(next)) return false;
	for (let k = i + 3; k < c.length; k++) if (!SPACE.test(c[k])) return true;
	return false;
}

/** The query's operands and operators as websearch_to_tsquery reads them (tsquery.c gettoken_query_websearch). */
function websearchItems(text: string): Item[] {
	const c = Array.from(text);
	const items: Item[] = [];
	let state: "first" | "operand" | "operator" = "first";
	let i = 0;
	const negated = () => items.length > 0 && items[items.length - 1].t === "op" && (items[items.length - 1] as { op: string }).op === "not";
	for (;;) {
		if (state !== "operator") {
			if (i >= c.length) {
				// An operator with nothing after it: a stop word stands in, which cleanup removes.
				if (state === "operand") items.push({ t: "value", text: "", negated: negated() });
				break;
			}
			const ch = c[i];
			if (ch === "-") {
				items.push({ t: "op", op: "not" });
				i += 1;
				state = "operand";
				continue;
			}
			if (ch === '"') {
				let j = i + 1;
				while (j < c.length && c[j] !== '"') j++;
				items.push({ t: "value", text: c.slice(i + 1, j).join(""), negated: negated() });
				i = j < c.length ? j + 1 : j;
				state = "operator";
				continue;
			}
			if (isQueryOperator(ch)) {
				i += 1;
				state = "operand";
				continue;
			}
			if (!SPACE.test(ch)) {
				let j = i + 1;
				while (j < c.length && !SPACE.test(c[j]) && !isQueryOperator(c[j]) && c[j] !== '"' && c[j] !== ":") j++;
				items.push({ t: "value", text: c.slice(i, j).join(""), negated: negated() });
				i = j;
				state = "operator";
				continue;
			}
			i += 1;
			continue;
		}
		if (i >= c.length) break;
		const ch = c[i];
		if (ch === '"') {
			items.push({ t: "op", op: "and" });
			state = "operand";
		} else if (orAt(c, i)) {
			items.push({ t: "op", op: "or" });
			i += 2;
			state = "operand";
		} else if (!SPACE.test(ch)) {
			items.push({ t: "op", op: "and" });
			state = "operand";
		} else {
			i += 1;
		}
	}
	return items;
}

/** One operand's words as a phrase, a stop word holding each gap (tsquery.c pushval_morph). */
function morph(value: string, config: TextConfig): Postfix[] {
	const words = textTokens(value, config).filter((t) => t.lexeme !== null);
	if (!words.length) return [{ t: "stop" }];
	const out: Postfix[] = [];
	let pos = 0;
	let count = 0;
	for (const w of words) {
		while (pos > 0 && pos + 1 < w.pos) {
			out.push({ t: "stop" });
			if (count) out.push({ t: "op", op: "phrase", distance: 1 });
			count += 1;
			pos += 1;
		}
		pos = w.pos;
		out.push({ t: "lex", lexeme: w.lexeme as string });
		if (count) out.push({ t: "op", op: "phrase", distance: 1 });
		count += 1;
	}
	return out;
}

/**
 * Stop words out of the tree (tsquery_cleanup.c clean_stopword_intree): a
 * phrase around a removed word grows by its distance, so "sat on the mat"
 * is sat <3> mat.
 */
function cleanStops(node: Node): { node: TsQuery | null; ladd: number; radd: number } {
	if (node.op === "lex") return { node, ladd: 0, radd: 0 };
	if (node.op === "stop") return { node: null, ladd: 0, radd: 0 };
	if (node.op === "not") {
		const inner = cleanStops(node.arg as Node);
		return inner.node ? { node: { op: "not", arg: inner.node }, ladd: inner.ladd, radd: inner.radd } : { node: null, ladd: inner.ladd, radd: inner.radd };
	}
	const l = cleanStops(node.left as Node);
	const r = cleanStops(node.right as Node);
	const phrase = node.op === "phrase";
	const distance = phrase ? node.distance : 0;
	if (!l.node && !r.node) {
		const add = phrase ? l.ladd + distance + r.ladd : Math.max(l.ladd, r.ladd);
		return { node: null, ladd: add, radd: add };
	}
	if (!l.node) return phrase ? { node: r.node, ladd: l.ladd + distance + r.ladd, radd: r.radd } : { node: r.node, ladd: r.ladd, radd: r.radd };
	if (!r.node) return phrase ? { node: l.node, ladd: l.ladd, radd: l.radd + distance + r.radd } : { node: l.node, ladd: l.ladd, radd: l.radd };
	if (phrase) return { node: { op: "phrase", left: l.node, right: r.node, distance: distance + l.radd + r.ladd }, ladd: l.ladd, radd: r.radd };
	return { node: { op: node.op, left: l.node, right: r.node }, ladd: 0, radd: 0 };
}

/**
 * websearch_to_tsquery(config, text): words joined by `and`, `or` between
 * operands (and binds first), `-word` for not, a quoted phrase or a
 * hyphenated word as a phrase; stop words leave the query. Null when nothing
 * is left, which matches no text.
 */
export function websearchQuery(text: string, config: TextConfig = "english"): TsQuery | null {
	const output: Postfix[] = [];
	const stack: Array<"and" | "or" | "not"> = [];
	const clean = (op: "and" | "or" | "not") => {
		while (stack.length) {
			const top = stack[stack.length - 1];
			if ((op !== "not" && PRIORITY[op] > PRIORITY[top]) || (op === "not" && PRIORITY[op] >= PRIORITY[top])) break;
			stack.pop();
			output.push({ t: "op", op: top, distance: 0 });
		}
	};
	for (const item of websearchItems(text)) {
		if (item.t === "value") output.push(...morph(item.text, config));
		else {
			clean(item.op);
			stack.push(item.op);
		}
	}
	clean("or");
	const built: Node[] = [];
	for (const p of output) {
		if (p.t === "lex") built.push({ op: "lex", lexeme: p.lexeme });
		else if (p.t === "stop") built.push({ op: "stop" });
		else if (p.op === "not") {
			const arg = built.pop();
			if (arg) built.push({ op: "not", arg: arg as TsQuery });
		} else {
			const right = built.pop();
			const left = built.pop();
			if (!left || !right) return null;
			built.push(p.op === "phrase" ? { op: "phrase", left: left as TsQuery, right: right as TsQuery, distance: p.distance } : { op: p.op, left: left as TsQuery, right: right as TsQuery });
		}
	}
	if (built.length !== 1) return null;
	return cleanStops(built[0]).node;
}

/** The query in PostgreSQL's text form ('red' | 'blue' & 'car'), for checks. */
export function queryText(q: TsQuery | null): string {
	if (!q) return "";
	// tsquery.c infix: parentheses round a weaker operator, and round a phrase on a phrase's right.
	const show = (n: TsQuery, parent: number, rightOfPhrase: boolean): string => {
		if (n.op === "lex") return `'${n.lexeme.replace(/'/g, "''")}'`;
		if (n.op === "not") {
			const inner = `!${show(n.arg, PRIORITY.not, false)}`;
			return PRIORITY.not < parent ? `( ${inner} )` : inner;
		}
		const p = PRIORITY[n.op];
		const sign = n.op === "phrase" ? (n.distance === 1 ? "<->" : `<${n.distance}>`) : n.op === "and" ? "&" : "|";
		const text = `${show(n.left, p, false)} ${sign} ${show(n.right, p, n.op === "phrase")}`;
		return p < parent || (n.op === "phrase" && rightOfPhrase) ? `( ${text} )` : text;
	};
	return show(q, -1, false);
}

/** The lexemes a query asks for, under `not` or not. */
function lexemes(q: TsQuery, into = new Set<string>()): Set<string> {
	if (q.op === "lex") into.add(q.lexeme);
	else if (q.op === "not") lexemes(q.arg, into);
	else {
		lexemes(q.left, into);
		lexemes(q.right, into);
	}
	return into;
}

// ─── @@ and phrases ──────────────────────────────────────────────────────────

/** Where each lexeme stands, as the evaluator may read them. */
type Positions = (lexeme: string) => readonly number[];

/** A phrase's match ends and its width (tsvector_op.c TS_phrase_execute), or null. */
function phraseAt(q: TsQuery, at: Positions): { pos: number[]; width: number } | null {
	if (q.op === "lex") {
		const p = at(q.lexeme);
		return p.length ? { pos: [...p], width: 0 } : null;
	}
	if (q.op !== "phrase") return holds(q, at) ? { pos: [], width: 0 } : null;
	const l = phraseAt(q.left, at);
	if (!l) return null;
	const r = phraseAt(q.right, at);
	if (!r) return null;
	const ends = new Set(l.pos);
	const pos = r.pos.filter((p) => ends.has(p - r.width - q.distance));
	return pos.length ? { pos, width: l.width + q.distance + r.width } : null;
}

function holds(q: TsQuery, at: Positions): boolean {
	switch (q.op) {
		case "lex":
			return at(q.lexeme).length > 0;
		case "not":
			return !holds(q.arg, at);
		case "and":
			return holds(q.left, at) && holds(q.right, at);
		case "or":
			return holds(q.left, at) || holds(q.right, at);
		case "phrase":
			return phraseAt(q, at) !== null;
	}
}

const NONE: readonly number[] = [];

/** to_tsvector(text) @@ query. A null query matches nothing. */
export function tsMatches(doc: TsDoc, q: TsQuery | null): boolean {
	return q !== null && holds(q, (l) => doc.vector.get(l) ?? NONE);
}

// ─── ts_rank_cd ──────────────────────────────────────────────────────────────

/** A float4 as PostgreSQL prints it and a client reads it back: the shortest decimal that is the same float4. */
function float4(x: number): number {
	const f = Math.fround(x);
	if (!Number.isFinite(f) || f === 0) return f;
	for (let digits = 1; digits <= 9; digits++) {
		const back = Number(f.toPrecision(digits));
		if (Math.fround(back) === f) return back;
	}
	return f;
}

/** 1 / weight D, as calc_rank_cd computes it from the float4 default weights. */
const INVERSE_D = 1 / Math.fround(0.1);

/**
 * ts_rank_cd(to_tsvector(text), query), normalization 0 (tsrank.c
 * calc_rank_cd and Cover): every cover (a smallest run of the query's words
 * that satisfies it, the next looked for after the start of the last) adds
 * 0.1 / (1 + the other positions inside it). As PostgreSQL returns it: a
 * float4, read back as the client reads it.
 */
export function tsRankCd(doc: TsDoc, q: TsQuery | null): number {
	if (!q) return 0;
	const asked = lexemes(q);
	const byPos = new Map<number, string[]>();
	for (const lexeme of asked) {
		for (const p of doc.vector.get(lexeme) ?? NONE) {
			const at = byPos.get(p);
			if (at) at.push(lexeme);
			else byPos.set(p, [lexeme]);
		}
	}
	const entries = [...byPos.entries()].sort((a, b) => a[0] - b[0]).map(([pos, lex]) => ({ pos, lex }));
	if (!entries.length) return 0;
	const windowHolds = (from: number, to: number) => {
		const seen = new Map<string, number[]>();
		for (let k = from; k <= to; k++) {
			for (const lexeme of entries[k].lex) {
				const at = seen.get(lexeme);
				if (at) at.push(entries[k].pos);
				else seen.set(lexeme, [entries[k].pos]);
			}
		}
		return holds(q, (l) => seen.get(l) ?? NONE);
	};
	let total = 0;
	let start = 0;
	while (start < entries.length) {
		let end = -1;
		for (let k = start; k < entries.length; k++) {
			if (windowHolds(start, k)) {
				end = k;
				break;
			}
		}
		if (end < 0) break;
		let begin = -1;
		for (let k = end; k >= start; k--) {
			if (windowHolds(k, end)) {
				begin = k;
				break;
			}
		}
		if (begin < 0) {
			start += 1;
			continue;
		}
		let inverse = 0;
		for (let k = begin; k <= end; k++) inverse += INVERSE_D;
		const cover = (end - begin + 1) / inverse;
		let noise = entries[end].pos - entries[begin].pos - (end - begin);
		if (noise < 0) noise = Math.trunc((end - begin) / 2);
		total += cover / (1 + noise);
		start = begin + 1;
	}
	return float4(total);
}

// ─── ts_headline ─────────────────────────────────────────────────────────────

export interface HeadlineOptions {
	maxWords: number;
	minWords: number;
	shortWord: number;
	startSel: string;
	stopSel: string;
}

/** search_moments' options: 'MaxWords=18, MinWords=8, StartSel=**, StopSel=**' (ShortWord 3). */
export const MOMENT_HEADLINE: HeadlineOptions = { maxWords: 18, minWords: 8, shortWord: 3, startSel: "**", stopSel: "**" };

interface HlWord {
	token: TextToken;
	/** The query lexeme it is, if any. */
	item: string | null;
	/** A second entry for a word two operands ask for: never shown, never interesting. */
	repeated: boolean;
	/** Its byte length. */
	len: number;
	pos: number;
}

function utf8Length(s: string): number {
	let n = 0;
	for (const ch of s) {
		const code = ch.codePointAt(0) ?? 0;
		n += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
	}
	return n;
}

/** Each matched term or phrase and where it ends (tsvector_op.c TS_execute_locations), or null when the query fails. */
function locations(q: TsQuery, at: Positions): Array<{ pos: number[]; width: number }> | null {
	switch (q.op) {
		case "lex": {
			const p = at(q.lexeme);
			return p.length ? [{ pos: [...p], width: 0 }] : null;
		}
		case "not":
			return locations(q.arg, at) ? null : [];
		case "and": {
			const l = locations(q.left, at);
			if (!l) return null;
			const r = locations(q.right, at);
			return r ? [...l, ...r] : null;
		}
		case "or": {
			// The distributive law, (a & b) | (c & d) = (a | c) & (a | d) & (b | c) & (b | d): each pair of
			// sides' locations becomes one, holding both sides' positions, so either word alone is a cover.
			const l = locations(q.left, at);
			const r = locations(q.right, at);
			if (!l && !r) return null;
			if (!l?.length) return r ?? [];
			if (!r?.length) return l;
			const out: Array<{ pos: number[]; width: number }> = [];
			for (const a of l) {
				for (const b of r) out.push({ pos: [...new Set([...a.pos, ...b.pos])].sort((x, y) => x - y), width: Math.max(a.width, b.width) });
			}
			return out;
		}
		case "phrase": {
			const p = phraseAt(q, at);
			return p ? [p] : null;
		}
	}
}

/**
 * ts_headline('english', text, query, options) with MaxFragments 0
 * (wparser_def.c prsd_headline, hlCover and mark_hl_words, PostgreSQL 14
 * and later): the covers of the query's matches, each lengthened to MinWords
 * words ending on a good word (one longer than ShortWord, not a number, or a
 * match) and at most MaxWords; the one holding its cover wins, then the one
 * with more matches, then a good end. Its matched words between StartSel
 * and StopSel. No match: the first MinWords words.
 */
export function tsHeadline(doc: TsDoc, q: TsQuery | null, o: HeadlineOptions = MOMENT_HEADLINE): string {
	const asked = new Map<string, number>();
	const count = (n: TsQuery | null) => {
		if (!n) return;
		if (n.op === "lex") asked.set(n.lexeme, (asked.get(n.lexeme) ?? 0) + 1);
		else if (n.op === "not") count(n.arg);
		else {
			count(n.left);
			count(n.right);
		}
	};
	count(q);
	const words: HlWord[] = [];
	for (const token of doc.tokens) {
		const item = token.lexeme !== null && asked.has(token.lexeme) ? token.lexeme : null;
		const w: HlWord = { token, item, repeated: false, len: utf8Length(token.text), pos: token.lexeme !== null ? token.pos : 0 };
		words.push(w);
		for (let k = 1; item !== null && k < (asked.get(item) ?? 0); k++) words.push({ ...w, repeated: true });
	}
	const nonWord = (i: number) => words[i].token.kind === "blank" || words[i].token.kind === "whole";
	const noEnd = (i: number) => nonWord(i) || words[i].token.kind === "number" || words[i].token.kind === "protocol";
	const interesting = (i: number) => words[i].item !== null && !words[i].repeated;
	const badEnd = (i: number) => (noEnd(i) || words[i].len <= o.shortWord) && !interesting(i);

	const at = (from: number, to: number): Positions => {
		const seen = new Map<string, number[]>();
		for (let i = from; i <= to; i++) {
			const w = words[i];
			if (w.item === null || w.repeated) continue;
			const list = seen.get(w.item);
			if (!list) seen.set(w.item, [w.pos]);
			else if (list[list.length - 1] < w.pos) list.push(w.pos);
		}
		return (l) => seen.get(l) ?? NONE;
	};
	const found = q ? locations(q, at(0, words.length - 1)) : null;

	/**
	 * The next cover at or after lexeme position `from` (hlCover): each term's
	 * first match at or after it sets the end, each one's last start before
	 * that end sets the start (never before `from`), and the query must hold
	 * on the query words between. Word indexes, and where to look next.
	 */
	const cover = (from: number): { p: number; q: number; next: number } | null => {
		if (!q || !found || !found.length) return null;
		let pos = from;
		for (;;) {
			let pose = -1;
			for (const loc of found) {
				const first = loc.pos.find((p) => p >= pos);
				if (first === undefined) return null;
				if (first > pose) pose = first;
			}
			let posb = Number.MAX_SAFE_INTEGER - 1;
			for (const loc of found) {
				let last = -1;
				for (let i = loc.pos.length - 1; i >= 0; i--) {
					const start = loc.pos[i] - loc.width;
					if (start <= pose) {
						last = start;
						break;
					}
				}
				if (last < posb) posb = last;
			}
			posb = Math.max(posb, pos);
			if (posb > pose) return null;
			let b = -1;
			let e = -1;
			for (let i = 0; i < words.length; i++) {
				if (words[i].item === null) continue;
				if (b < 0 && words[i].pos >= posb) b = i;
				if (words[i].pos <= pose) e = i;
				else break;
			}
			if (b >= 0 && e >= b && holds(q, at(b, e))) return { p: b, q: e, next: posb + 1 };
			pos = posb + 1;
		}
	};

	let bestb = -1;
	let beste = -1;
	let bestlen = -1;
	let bestcover = false;
	let next = 0;
	for (let c = cover(next); c; c = cover(next)) {
		next = c.next;
		const { p, q: last } = c;
		let curlen = 0;
		let poslen = 0;
		let posb = p;
		let pose = p;
		let i = p;
		for (; i <= last && curlen < o.maxWords; i++) {
			if (!nonWord(i)) curlen += 1;
			if (interesting(i)) poslen += 1;
			pose = i;
		}
		if (curlen < o.maxWords) {
			for (i = i - 1; i < words.length && curlen < o.maxWords; i++) {
				if (i > last) {
					if (!nonWord(i)) curlen += 1;
					if (interesting(i)) poslen += 1;
				}
				pose = i;
				if (badEnd(i)) continue;
				if (curlen >= o.minWords) break;
			}
			if (curlen < o.minWords) {
				for (i = p - 1; i >= 0; i--) {
					if (!nonWord(i)) curlen += 1;
					if (interesting(i)) poslen += 1;
					if (curlen >= o.maxWords) break;
					if (badEnd(i)) continue;
					if (curlen >= o.minWords) break;
				}
				posb = i >= 0 ? i : 0;
			}
		} else {
			if (i > last) i = last;
			for (; curlen > o.minWords; i--) {
				if (!badEnd(i)) break;
				if (!nonWord(i)) curlen -= 1;
				if (interesting(i)) poslen -= 1;
				pose = i - 1;
			}
		}
		const poscover = posb <= p && pose >= last;
		if (
			(poscover && !bestcover) ||
			(poscover === bestcover && poslen > bestlen) ||
			(poscover === bestcover && poslen === bestlen && !badEnd(pose) && beste >= 0 && badEnd(beste))
		) {
			bestb = posb;
			beste = pose;
			bestlen = poslen;
			bestcover = poscover;
		}
	}
	if (bestlen < 0) {
		let curlen = 0;
		let pose = -1;
		for (let i = 0; i < words.length && curlen < o.minWords; i++) {
			if (!nonWord(i)) curlen += 1;
			pose = i;
		}
		bestb = 0;
		beste = pose;
	}
	let out = "";
	for (let i = Math.max(0, bestb); i <= beste && i < words.length; i++) {
		const w = words[i];
		if (w.repeated || w.token.kind === "whole") continue;
		out += w.item !== null ? `${o.startSel}${w.token.text}${o.stopSel}` : w.token.text;
	}
	return out;
}

// ─── What to ask the store for ───────────────────────────────────────────────

const ENDINGS = [
	"",
	"s",
	"es",
	"e",
	"ed",
	"d",
	"ing",
	"er",
	"ers",
	"est",
	"ly",
	"ness",
	"ful",
	"ment",
	"ments",
	"ion",
	"ions",
	"ation",
	"ations",
	"al",
	"ally",
	"ic",
	"ical",
	"ically",
	"ity",
	"ities",
	"ive",
	"ize",
	"ized",
	"izing",
	"ization",
	"able",
	"ance",
	"ence",
	"ant",
	"ent",
	"ism",
	"ate",
	"ated",
	"ating",
	"ator",
	"ous",
	"ies",
	"ied",
	"y",
	"iness",
];

/**
 * The spellings of a word the store's index may hold that to_tsvector roots
 * as `lexeme`: the word, its inflections and derivations ("photograph":
 * photographs, photographer, photographed…), and a possessive, which the
 * store keeps as one word. The store matches words as written; a record it
 * returns is then checked here with the stemmer.
 */
function spellings(word: string, lexeme: string, config: TextConfig): string[] {
	const possessive = (w: string) => (w.endsWith("s") ? [w] : [w, `${w}'s`]);
	if (config === "simple") return possessive(word);
	const bases = new Set([word, lexeme, lexeme.slice(0, -1)]);
	if (!lexeme.endsWith("e")) bases.add(`${lexeme}e`);
	if (lexeme.endsWith("i")) {
		bases.add(`${lexeme.slice(0, -1)}y`);
		bases.add(`${lexeme.slice(0, -1)}ie`);
	}
	if (/[^aeiouy][aeiouy][^aeiouywx]$/.test(lexeme)) bases.add(`${lexeme}${lexeme.slice(-1)}`);
	const out = new Set<string>(possessive(word));
	for (const b of bases) {
		if (!b) continue;
		// A final e goes before an ending that starts with a vowel (closing, not closeing), but not after ee, oe or ye.
		const dropsE = /[^eoy]e$/.test(b);
		for (const end of ENDINGS) {
			if (dropsE && /^[aeiou]/.test(end)) continue;
			const w = `${b}${end}`;
			if (!/^[\p{L}\p{N}]+$/u.test(w) || ENGLISH_STOP.has(w) || englishStem(w) !== lexeme) continue;
			out.add(w);
			// The store keeps a possessive as one word: the word and its people (the photographer's).
			if (end === "" || end === "er") for (const p of possessive(w)) out.add(p);
		}
	}
	return [...out];
}

/**
 * The words a BM25 read asks the store for so that its records hold every
 * text the query can match: each spelling of each word the query asks for,
 * the words under `not` left out. A hyphenated word is asked for by its
 * parts, which the store keeps apart; a number, host or path as written.
 */
export function websearchStoreWords(text: string, config: TextConfig = "english"): string[] {
	return [...storeWordsOf(text, config).words];
}

/**
 * The store words of a query, the lexemes whose texts they gather, and the
 * words of each lexeme: a text whose to_tsvector holds the lexeme holds one
 * of them, as far as the spellings reach (`spellings`).
 */
function storeWordsOf(text: string, config: TextConfig): { words: Set<string>; lexemes: Set<string>; byLexeme: Map<string, Set<string>> } {
	const words = new Set<string>();
	const lexemes = new Set<string>();
	const byLexeme = new Map<string, Set<string>>();
	const add = (lexeme: string, word: string) => {
		words.add(word);
		let held = byLexeme.get(lexeme);
		if (!held) {
			held = new Set();
			byLexeme.set(lexeme, held);
		}
		held.add(word);
	};
	for (const item of websearchItems(text)) {
		if (item.t !== "value" || item.negated) continue;
		let asked = false;
		for (const token of textTokens(item.text, config)) {
			if (token.lexeme === null || token.kind === "whole") continue;
			asked = true;
			lexemes.add(token.lexeme);
			if (token.kind === "word") {
				for (const s of spellings(foldApostrophes(token.text.toLowerCase()), token.lexeme, config)) add(token.lexeme, s);
			} else {
				for (const part of ftsTokens(token.text)) add(token.lexeme, part);
			}
		}
		// A word the store keeps whole across an apostrophe or a dot, where the parser splits it ("isn't"):
		// a text may hold each lexeme the parser makes of it as that one word.
		if (!asked) continue;
		for (const word of ftsTokens(item.text)) {
			if (!/['.]/.test(word)) continue;
			words.add(word);
			for (const token of textTokens(word, config)) if (token.lexeme !== null && token.kind !== "whole") add(token.lexeme, word);
		}
	}
	return { words, lexemes, byLexeme };
}

/**
 * The words a text must hold in the store for the query to match it, as a
 * filter the store runs beside its word ranking (records.ts: the caption and
 * on-screen reads): each lexeme the query needs as one of its spellings
 * (the words `websearchStoreWords` asks for, grouped by lexeme), `and` and a
 * phrase as every part, `or` as one part. `not` asks nothing, nor does a
 * lexeme the store keeps no word of (a hyphenated word whole: its parts
 * stand in the phrase beside it). Every text the query matches passes,
 * except one holding a word only in a spelling `spellings` does not make;
 * null when the query needs no word the store keeps.
 */
export function websearchStoreFilter(text: string, config: TextConfig = "english"): WordsFilter | null {
	const q = websearchQuery(text, config);
	if (!q) return null;
	const { byLexeme } = storeWordsOf(text, config);
	const flat = (op: "all" | "either", parts: readonly WordsFilter[]): WordsFilter[] => parts.flatMap((p) => (op in p ? (p as Record<typeof op, readonly WordsFilter[]>)[op] : [p]));
	const build = (n: TsQuery): WordsFilter | null => {
		switch (n.op) {
			case "lex": {
				const held = byLexeme.get(n.lexeme);
				return held?.size ? { any: [...held] } : null;
			}
			case "not":
				return null;
			case "or": {
				const l = build(n.left);
				const r = build(n.right);
				// A side that asks nothing can hold on any text: so can the whole.
				return l && r ? { either: flat("either", [l, r]) } : null;
			}
			case "and":
			case "phrase": {
				const parts = [build(n.left), build(n.right)].filter((p): p is WordsFilter => p !== null);
				return parts.length === 0 ? null : parts.length === 1 ? parts[0] : { all: flat("all", parts) };
			}
		}
	};
	return build(q);
}

/** Every position a phrase check can ask for, for a lexeme taken as present anywhere. */
const ANYWHERE: readonly number[] = Array.from({ length: 256 }, (_, i) => i + 1);

/**
 * Whether the query can hold on a text that holds none of the words a store
 * read asks for (`websearchStoreWords`), so a word read would miss it: with
 * none of its lexemes ("-dog", "cat or -dog"), or with only lexemes the read
 * does not ask for (a hyphenated word whose parts are stop words: "up-to",
 * "up-to or date"). Such a query is answered from rows.
 */
export function wordReadMisses(q: TsQuery | null, text: string, config: TextConfig = "english"): boolean {
	if (q === null) return false;
	const { lexemes } = storeWordsOf(text, config);
	return holds(q, () => NONE) || holds(q, (l) => (lexemes.has(l) ? NONE : ANYWHERE));
}
