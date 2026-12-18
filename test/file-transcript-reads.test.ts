/**
 * Every read of a file's transcript goes through lib/transcript/file.ts:
 * the heavy columns
 * (transcript_json, clip_analysis_json, vision_frames) of the tables that keep
 * them (external_media_transcripts, library_items), and a person's own word
 * edits (transcript_user_edits). A source-level check over the whole source
 * tree, every file git lists outside test/ (new files too), read with the
 * TypeScript parser so comments, strings and JSX are taken for what they are.
 *
 * A direct read is one of:
 *  - "select": a `.select(...)` that names a heavy column, itself or through a
 *    const of the same file, or embeds every column of a transcript table; a
 *    `.select("*")` or `.select()` on a table that keeps them; a
 *    `.select(columns)` on such a table whose columns the file cannot name;
 *    any `.select(...)` on transcript_user_edits.
 *  - "every column": a `.select("*")` or `.select()` on a table the file
 *    cannot name (a parameter, a field), unless an `isTranscriptTable(...)`
 *    test there sends the transcript tables through the helper.
 *  - "handed on": a call's arguments, or an object's values, that name a
 *    transcript table and a heavy column together: a generic reader, or the
 *    list of tables one reads.
 * Writes (update, upsert, insert), filters (`.or`, `.not`, `.is`) that only
 * name a column, and counts (`head: true`) are not reads.
 *
 *   pnpm exec tsx --test test/file-transcript-reads.test.ts
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { HEAVY_COLUMNS, TRANSCRIPT_EDITS_TABLE, TRANSCRIPT_TABLES } from "../lib/transcript/file";

const ROOT = join(import.meta.dirname, "..");
/** The source tree: everything that ships, or runs against the database. Tests make rows of their own. */
const FOLDERS = ["app/", "bridge/", "components/", "desktop/", "integrations/", "lib/", "packages/", "scripts/", "sites/", "src/", "workers/", "proxy.ts"];
const HELPER = "lib/transcript/file.ts";
/** The helper's reads: a call of one is a routed read. */
const HELPER_CALLS = new Set(["fileTranscript", "fileTranscriptRow", "fileTranscriptEdits"]);

type Kind = "select" | "every column" | "handed on";

/** Files allowed this many direct reads of a kind, and why. The counts are exact: a new read fails, and so does one fewer. */
const ALLOWED: Record<string, { reads: Partial<Record<Kind, number>>; why: string }> = {
	"lib/source/store/write.ts": {
		reads: { select: 1 },
		why: "the records writer reads the rows a file's records are made from (transcriptOf); through the helper, once fileTranscriptRow answers from records, it would make records from records",
	},
	"lib/library-media/items.ts": {
		reads: { select: 1 },
		why: 'POST reads back the row it has just inserted (`.insert(…).select("*")`), whose transcript is the empty one a new row gets; the client is handed the whole row',
	},
	"lib/storage/reconcile.ts": {
		reads: { "handed on": 1 },
		why: "its list of URL columns names library_items.transcript_json, and the read of that list goes through fileTranscript (isTranscriptTable)",
	},
	"lib/pipeline/bundle/web-import.ts": {
		reads: { "every column": 1 },
		why: "allRows reads every column of the pipeline's RSS and website tables, never a table that keeps a transcript",
	},
	"lib/clip/links/store.ts": {
		reads: { "every column": 1 },
		why: "reads every column of clip_links, named by LINK_TABLE in lib/clip/links/table.ts (another file, so the scan cannot name it); links keep no transcript",
	},
	"lib/clip/links/why.ts": {
		reads: { "every column": 1 },
		why: "reads every column of clip_links through the same LINK_TABLE; links keep no transcript",
	},
};

const TABLES = new Set<string>(TRANSCRIPT_TABLES);
const heavyIn = (texts: string[]) => texts.some((t) => HEAVY_COLUMNS.some((c) => t.includes(c)));
const starIn = (texts: string[]) => texts.some((t) => t.split(",").some((part) => part.trim() === "*"));
/** An embedded transcript table's every column: `external_media_transcripts(*)`. */
const EMBEDDED_ALL = new RegExp(`\\b(${TRANSCRIPT_TABLES.join("|")})(![\\w]+)?\\s*\\(\\s*\\*`);
const embedsAll = (texts: string[]) => texts.some((t) => EMBEDDED_ALL.test(t));

type Consts = Map<string, ts.Expression[]>;

/** Every `const name = …` of the file, by name (one name may be declared in several scopes). */
function constsOf(file: ts.SourceFile): Consts {
	const out: Consts = new Map();
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) {
			out.set(node.name.text, [...(out.get(node.name.text) ?? []), node.initializer]);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return out;
}

/** The strings an expression can be, as far as the file says; `known` is false where it does not (a parameter, a field, an import). */
interface Texts {
	texts: string[];
	known: boolean;
}
const UNKNOWN: Texts = { texts: [], known: false };
const both = (...parts: Texts[]): Texts => ({ texts: parts.flatMap((p) => p.texts), known: parts.every((p) => p.known) });

function textsOf(node: ts.Node | undefined, consts: Consts, depth = 0): Texts {
	if (!node) return { texts: [], known: true };
	if (depth > 8) return UNKNOWN;
	const next = (n: ts.Node) => textsOf(n, consts, depth + 1);
	if (ts.isStringLiteralLike(node)) return { texts: [node.text], known: true };
	if (ts.isTemplateExpression(node)) {
		return both({ texts: [node.head.text], known: true }, ...node.templateSpans.flatMap((s) => [next(s.expression), { texts: [s.literal.text], known: true }]));
	}
	if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
		return next(node.expression);
	}
	if (ts.isIdentifier(node)) {
		const inits = consts.get(node.text);
		return inits ? both(...inits.map(next)) : UNKNOWN;
	}
	if (ts.isShorthandPropertyAssignment(node)) return next(node.name);
	if (ts.isBinaryExpression(node)) {
		const op = node.operatorToken.kind;
		if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return both(next(node.left), next(node.right));
		return UNKNOWN;
	}
	if (ts.isConditionalExpression(node)) return both(next(node.whenTrue), next(node.whenFalse));
	if (ts.isArrayLiteralExpression(node)) return both(...node.elements.map(next));
	// ["a", "b"].join(", ")
	if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") return next(node.expression.expression);
	return UNKNOWN;
}

const isCallOf = (node: ts.Node, name: string): node is ts.CallExpression =>
	ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name;

/** The `.from(...)` a `.select(...)` chains on, when the chain has one. */
function fromOf(select: ts.CallExpression): ts.CallExpression | null {
	let node: ts.Expression = (select.expression as ts.PropertyAccessExpression).expression;
	for (let hops = 0; hops < 60; hops++) {
		if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) node = node.expression;
		else if (isCallOf(node, "from")) return node;
		else if (ts.isCallExpression(node)) node = node.expression;
		else if (ts.isPropertyAccessExpression(node)) node = node.expression;
		else return null;
	}
	return null;
}

/** `select(cols, { count, head: true })`: a count, no row read. */
function countOnly(select: ts.CallExpression): boolean {
	const opts = select.arguments[1];
	return (
		!!opts &&
		ts.isObjectLiteralExpression(opts) &&
		opts.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "head" && p.initializer.kind === ts.SyntaxKind.TrueKeyword)
	);
}

/** Inside an `isTranscriptTable(...)` test, in the same function, that sends the transcript tables to the helper. */
function routedByTest(node: ts.Node): boolean {
	for (let p = node.parent; p && !ts.isFunctionLike(p); p = p.parent) {
		const cond = ts.isConditionalExpression(p) ? p.condition : ts.isIfStatement(p) ? p.expression : null;
		if (cond && /\bisTranscriptTable\s*\(/.test(cond.getText()) && /\bfileTranscript\s*\(/.test(p.getText())) return true;
	}
	return false;
}

/** Values that name a transcript table and, in another value, a heavy column. */
function handsOn(values: readonly ts.Node[], consts: Consts): boolean {
	const resolved = values.map((v) => textsOf(v, consts));
	const tableAt = resolved.findIndex((r) => r.known && r.texts.some((t) => TABLES.has(t)));
	return tableAt >= 0 && resolved.some((r, i) => i !== tableAt && heavyIn(r.texts));
}

function scriptKind(fileName: string): ts.ScriptKind {
	if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
	if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
	if (/\.(js|mjs|cjs)$/.test(fileName)) return ts.ScriptKind.JS;
	return ts.ScriptKind.TS;
}

export interface DirectRead {
	line: number;
	kind: Kind;
	what: string;
}

/** The direct reads in one file's source, and the helper reads it makes. */
export function readsOf(source: string, fileName = "file.ts"): { direct: DirectRead[]; routed: number } {
	const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
	const consts = constsOf(file);
	const direct: DirectRead[] = [];
	let routed = 0;
	const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
	const shown = (node: ts.Node | undefined) => (node ? node.getText(file).replace(/\s+/g, " ").slice(0, 120) : "");
	const visit = (node: ts.Node): void => {
		if (isCallOf(node, "select")) {
			const arg = node.arguments[0];
			const columns = textsOf(arg, consts);
			const every = (!arg || starIn(columns.texts)) && !countOnly(node);
			const from = fromOf(node);
			const table = from ? textsOf(from.arguments[0], consts) : null;
			const names = table?.known ? table.texts : [];
			const what = `select(${shown(arg)})`;
			if (heavyIn(columns.texts) || embedsAll(columns.texts)) direct.push({ line: lineOf(node), kind: "select", what });
			else if (names.includes(TRANSCRIPT_EDITS_TABLE)) direct.push({ line: lineOf(node), kind: "select", what: `from(${shown(from?.arguments[0])}).${what}` });
			else if (names.some((t) => TABLES.has(t)) && (every || !columns.known)) direct.push({ line: lineOf(node), kind: "select", what: `from(${shown(from?.arguments[0])}).${what}` });
			else if (table && !table.known && every && !routedByTest(node)) direct.push({ line: lineOf(node), kind: "every column", what: `from(${shown(from?.arguments[0])}).${what}` });
		} else if (ts.isCallExpression(node)) {
			const callee = node.expression;
			const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
			if (ts.isIdentifier(callee) && HELPER_CALLS.has(name)) routed += 1;
			else if (name !== "from" && handsOn(node.arguments, consts)) direct.push({ line: lineOf(node), kind: "handed on", what: `${name || "a call"}(${shown(node.arguments[0])}, …)` });
		}
		if (ts.isObjectLiteralExpression(node)) {
			const values = node.properties.flatMap((p): ts.Node[] => (ts.isPropertyAssignment(p) ? [p.initializer] : ts.isShorthandPropertyAssignment(p) ? [p] : []));
			if (handsOn(values, consts)) direct.push({ line: lineOf(node), kind: "handed on", what: shown(node).slice(0, 80) });
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return { direct, routed };
}

/** Words only a file that can hold a read or a helper call has; git grep finds those files, and only they are parsed. */
const NEEDLES = [...HEAVY_COLUMNS, ...TRANSCRIPT_TABLES, TRANSCRIPT_EDITS_TABLE, "fileTranscript"];
const worthReading = (src: string) => NEEDLES.some((n) => src.includes(n)) || (src.includes(".select(") && /["'`]\*["'`]|\.select\(\s*\)/.test(src));

/** The tree's files (tracked, and new ones git does not ignore) that may hold a read. */
function sourceFiles(): string[] {
	let out = "";
	try {
		out = execFileSync(
			"git",
			["grep", "--untracked", "-l", "-z", "-E", [...NEEDLES, String.raw`\.select\([[:space:]]*\)`, `["'\`]\\*["'\`]`].join("|"), "--", ...FOLDERS],
			{ cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		);
	} catch (e) {
		if ((e as { status?: number }).status !== 1) throw e; // 1: no file matched
	}
	return out
		.split("\0")
		.filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && !f.endsWith(".d.ts"))
		.filter((f) => !/(^|\/)(node_modules|dist|\.next|\.output)\//.test(f))
		.filter((f) => !/\.(test|spec)\.[a-z]+$/.test(f) && !f.includes("/__tests__/"));
}

const kinds = (src: string, name?: string) => readsOf(src, name).direct.map((r) => r.kind);

test("the check finds a direct read, through a const too, and passes the helper", () => {
	assert.deepEqual(
		readsOf(`const { data } = await supabase.from("external_media_transcripts").select("id, transcript_json").eq("id", id);`).direct,
		[{ line: 1, kind: "select", what: 'select("id, transcript_json")' }],
	);
	assert.deepEqual(kinds(`const COLS = "filename, vision_frames";\nawait db.from("x").select(COLS);`), ["select"]);
	assert.deepEqual(kinds(`const COLS = \`\${BASE}, clip_analysis_json\`;\nawait db.from("x").select(COLS);`), ["select"]);
	assert.deepEqual(kinds(`await supabase\n\t.from("library_items")\n\t.select("*")\n\t.eq("library_id", p);`), ["select"]);
	assert.deepEqual(kinds(`await supabase.from("projects").select("*");`), [], "another table's every column");
	assert.deepEqual(kinds(`await fileTranscript(supabase, "external_media_transcripts", "id, transcript_json").eq("id", id);`), []);
	assert.deepEqual(kinds(`await fileTranscriptRow(supabase, { provider, fileId }, "transcript_json");`), []);
	assert.deepEqual(kinds(`await fileTranscriptEdits(supabase, { userId, sourceType, sourceId }, "edited_words");`), []);
	assert.deepEqual(
		kinds(`// .select("transcript_json") in a comment\nawait db.from("t").update({ transcript_json: body }).or("vision_frames.not.is.null");`),
		[],
		"a comment, a write and a filter",
	);
	assert.deepEqual(kinds(`export const A = () => <p>Don't .select("transcript_json") here</p>;`, "a.tsx"), [], "JSX text is not code");
	assert.equal(readsOf(`await fileTranscript(db, "library_items", "*");\nawait fileTranscriptRow(db, f, "transcript_json");`).routed, 2);
});

test("the check finds the reads a text search missed", () => {
	assert.deepEqual(kinds(`export function f(db, cols) { return db.from("external_media_transcripts").select(cols); }`), ["select"], "columns the file cannot name");
	assert.deepEqual(kinds(`await db.from("library_items").insert(row).select().single();`), ["select"], "every column read back after a write");
	assert.deepEqual(kinds(`await db.from("pipeline_queue").select("id, external_media_transcripts(*)");`), ["select"], "an embedded transcript table");
	assert.deepEqual(kinds(`await db.from("transcript_user_edits").select("edited_words").eq("user_id", u).maybeSingle();`), ["select"], "a person's edits");
	assert.deepEqual(kinds(`await db.from("transcript_user_edits").delete().eq("user_id", u);`), [], "deleting a person's edits is a write");
	assert.deepEqual(kinds(`async function page(db, section) { return db.from(section.table).select(section.columns ?? "*"); }`), ["every column"]);
	assert.deepEqual(
		kinds(`function page(db, s) { const c = s.columns ?? "*"; return isTranscriptTable(s.table) ? fileTranscript(db, s.table, c) : db.from(s.table).select(c); }`),
		[],
		"the transcript tables sent through the helper",
	);
	assert.deepEqual(kinds(`await db.from(table).select("*", { count: "exact", head: true });`), [], "a count reads no row");
	assert.deepEqual(kinds(`await one(db, "external_media_transcripts", "filename, transcript_json", ref);`), ["handed on"], "a generic reader");
	assert.deepEqual(kinds(`const SOURCES = [{ table: "library_items", columns: ["url", "transcript_json"] }];`), ["handed on"], "a list of tables to read");
	assert.deepEqual(kinds(`await one(db, "external_media_transcripts", "filename, content_type", ref);`), [], "light columns");
});

function scanTree(): { found: Array<{ path: string } & DirectRead>; routed: number } {
	const found: Array<{ path: string } & DirectRead> = [];
	let routed = 0;
	for (const path of sourceFiles()) {
		if (path === HELPER) continue;
		let src: string;
		try {
			src = readFileSync(join(ROOT, path), "utf8");
		} catch {
			continue; // listed by git but deleted in the working tree
		}
		if (!worthReading(src)) continue;
		const reads = readsOf(src, path);
		routed += reads.routed;
		for (const read of reads.direct) found.push({ path, ...read });
	}
	return { found, routed };
}

const tree = scanTree();

const countIn = (path: string, kind: Kind) => tree.found.filter((r) => r.path === path && r.kind === kind).length;

test("the source tree reads transcripts, ideas, vision lines and a person's edits only through lib/transcript/file.ts", () => {
	const outside = tree.found
		.filter((r) => countIn(r.path, r.kind) > (ALLOWED[r.path]?.reads[r.kind] ?? 0))
		.map((r) => `${r.path}:${r.line}: ${r.kind}: ${r.what}`);
	assert.deepEqual(outside, [], "read these through lib/transcript/file.ts (fileTranscriptRow, fileTranscript, fileTranscriptEdits), or say why in ALLOWED");
	// A scan that read nothing would pass the check above: the helper's own callers show it read the tree.
	// 33 on 2026-12-15 (D6); the floor sits well under that, as reads may still leave when their callers go.
	assert.ok(tree.routed >= 20, `the reads routed through the helper: ${tree.routed}`);
});

test("ALLOWED matches the code (lower a count, or take the file out, once its reads go)", () => {
	const fewer = Object.entries(ALLOWED).flatMap(([path, { reads }]) =>
		Object.entries(reads)
			.filter(([kind, n]) => countIn(path, kind as Kind) < (n ?? 0))
			.map(([kind, n]) => `${path}: ${kind} ${n} → ${countIn(path, kind as Kind)}`),
	);
	assert.deepEqual(fewer, []);
});
