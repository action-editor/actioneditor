/**
 * The English texts the GPU studio page (workers/gpu-panel/gpu-panel.html) shows from its script, and the job names
 * and blurbs the panel server sends it (JOBS in gpu-panel.mjs). Each is a key of page-text.json. A template literal
 * becomes a {named} template; an HTML template gives the texts between its tags. The page's static text is checked in
 * the browser (test/browser/gpu-panel-text.spec.ts), which sees it as the translator does.
 *
 *   pnpm exec tsx scripts/gpu-panel-text-keys.ts     # prints the keys page-text.json does not have yet
 */
import { readFileSync } from "node:fs";
import ts from "typescript";

/** A text a person reads: words, not code (ids, classes, paths, CSS, event names, mime types). */
export function isProse(s: string): boolean {
	const t = s.replace(/\{[a-zA-Z]\w*\}/g, "x").trim();
	const words = s.replace(/\{[a-zA-Z]\w*\}/g, " ");
	if (!/\p{L}{3}/u.test(words) && !/^\p{L}{2}$/u.test(words.trim())) return false; // a word outside the {parts}
	if (/=["']/.test(t) || /^&[a-z]+;$/.test(t)) return false; // an attribute or an entity
	if (/^[\w-]+=\S*$/.test(t)) return false; // a cookie or query: name=value;path=/
	if (/^(https?:|\/|#|\.|data:|blob:|[a-z]+\/[a-z0-9.+-]+$)/.test(t)) return false;
	if (/^[a-z0-9_$-]+$/i.test(t) && !/^[A-Z][a-z]+$/.test(t) && !/^[A-Z][a-z]+[A-Z]?$/.test(t)) {
		// one token: keep a capitalised word ("Reset", "Image"), drop identifiers (start-error, txt2img, aspectRatio)
		return /^[A-Z][a-z]{2,}$/.test(t);
	}
	if (/[;{}]/.test(t) && /:/.test(t)) return false; // CSS
	if (/^[\w-]+(\s+[\w-]+)*$/.test(t) && t === t.toLowerCase() && !/\s/.test(t)) return false;
	if (/^[a-z][\w-]*(\s+[a-z][\w-]*)+$/.test(t) && /-/.test(t)) return false; // class lists: "row muted hidden"
	return true;
}

const CODE_CALLS = new Set([
	"getElementById", "querySelector", "querySelectorAll", "closest", "matches", "add", "remove", "toggle", "contains",
	"setAttribute", "getAttribute", "removeAttribute", "hasAttribute", "addEventListener", "removeEventListener",
	"createElement", "fetch", "api", "get", "set", "has", "delete", "getItem", "setItem", "removeItem", "startsWith",
	"endsWith", "includes", "split", "replace", "replaceAll", "indexOf", "test", "match", "postMessage", "dispatchEvent",
	"append", "open", "$", "log", "warn", "error", "debug", "toLocaleString", "toFixed", "padStart", "join", "push",
]);

/** A string literal used as code (a key, an id, a comparison, a request) rather than shown. */
function usedAsCode(node: ts.Node): boolean {
	const p = node.parent;
	if (!p) return false;
	if (ts.isPropertyAssignment(p) && p.name === node) return true;
	if (ts.isElementAccessExpression(p)) return true;
	if (ts.isCaseClause(p)) return true;
	if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
	if (ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InKeyword].includes(p.operatorToken.kind)) return true;
	if (ts.isCallExpression(p) && p.arguments.includes(node as ts.Expression)) {
		const callee = p.expression;
		const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
		if (CODE_CALLS.has(name)) return true;
	}
	if (ts.isNewExpression(p) && ts.isIdentifier(p.expression) && /Error|URL|RegExp|Blob|Event/.test(p.expression.text)) return false;
	return false;
}

/** A name for a ${} part: the last identifier in it ("job.label" → label), else x, y, z… */
function partName(expr: ts.Expression, taken: Set<string>): string {
	let name = "";
	const visit = (n: ts.Node) => {
		if (ts.isIdentifier(n)) name = n.text;
		else if (ts.isPropertyAccessExpression(n)) name = n.name.text;
		else if (ts.isCallExpression(n)) visit(n.expression);
		else if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n)) visit(n.expression);
	};
	visit(expr);
	if (!/^[a-zA-Z]\w*$/.test(name) || taken.has(name)) {
		for (const c of "xyzuvw") if (!taken.has(c)) { name = c; break; }
	}
	taken.add(name);
	return name;
}

const TAG = /<\/?[a-zA-Z][^>]*>/g;

/** The texts in one script's source. */
export function scriptTexts(source: string): Set<string> {
	const out = new Set<string>();
	const add = (s: string) => {
		const t = s.replace(/\s+/g, " ").trim();
		if (t && isProse(t)) out.add(t);
	};
	const file = ts.createSourceFile("page.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const visit = (node: ts.Node) => {
		if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && !usedAsCode(node)) {
			if (/<[a-z][^>]*>/i.test(node.text)) for (const piece of node.text.split(TAG)) add(piece);
			else add(node.text);
		} else if (ts.isTemplateExpression(node) && !usedAsCode(node)) {
			const taken = new Set<string>();
			let text = node.head.text;
			for (const span of node.templateSpans) text += `{${partName(span.expression, taken)}}` + span.literal.text;
			if (/<[a-z][^>]*>/i.test(text)) {
				// HTML: the texts between the tags (a piece that is only a {part} is data, not words)
				for (const piece of text.split(TAG)) if (piece.replace(/\{[a-zA-Z]\w*\}/g, "").trim()) add(piece);
			} else add(text);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return out;
}

/** The page's scripts (not the JSON the server puts in, not lightning-only ones). */
export function pageScripts(html: string): string[] {
	const page = html.replace(/<!-- lightning-only[\s\S]*?<!-- \/lightning-only -->/g, "");
	return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1].replace(/\{\{[A-Z_]+\}\}/g, "{}").replace(/\/\*PAGE_TEXT\*\/[^\n]*/, "{};"));
}

/** JOBS' labels and blurbs in the panel server's source. */
export function jobTexts(serverSource: string): Set<string> {
	const out = new Set<string>();
	const file = ts.createSourceFile("gpu-panel.mjs", serverSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const visit = (node: ts.Node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "JOBS" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
			for (const job of node.initializer.properties) {
				if (!ts.isPropertyAssignment(job) || !ts.isObjectLiteralExpression(job.initializer)) continue;
				for (const prop of job.initializer.properties) {
					if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && ["label", "blurb"].includes(prop.name.text) && ts.isStringLiteralLike(prop.initializer) && prop.initializer.text.trim()) {
						out.add(prop.initializer.text.replace(/\s+/g, " ").trim());
					}
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return out;
}

/** Every key the scripts and the server give. */
export function panelKeys(root = "."): Set<string> {
	const html = readFileSync(`${root}/workers/gpu-panel/gpu-panel.html`, "utf8");
	const keys = new Set<string>();
	for (const script of pageScripts(html)) for (const t of scriptTexts(script)) keys.add(t);
	for (const t of jobTexts(readFileSync(`${root}/workers/gpu-panel/gpu-panel.mjs`, "utf8"))) keys.add(t);
	return keys;
}

if (process.argv[1]?.endsWith("gpu-panel-text-keys.ts")) {
	const have = JSON.parse(readFileSync("workers/gpu-panel/page-text.json", "utf8")).text.es ?? {};
	const keys = [...panelKeys()].filter((k) => !(k in have));
	console.log(JSON.stringify(keys, null, 1));
	console.error(`${keys.length} keys without a translation`);
}
