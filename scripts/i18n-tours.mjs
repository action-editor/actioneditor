#!/usr/bin/env node
/**
 * The guided tours' words, read from the tour step files (the English source)
 * into lib/i18n/messages/en/tours.json, where the popover looks them up by
 * tour and step id. Run `node scripts/i18n-tours.mjs --write` after changing a
 * step's words, then translate the changed keys in the other languages;
 * test/i18n-tours.test.ts fails while en/tours.json is out of date.
 *
 * Read with the TypeScript parser rather than imported: the step files pull
 * in the editor's stores and UI.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EDITOR = path.join(repo, "packages/actioneditor-editor");
const DIRS = [path.join(EDITOR, "tour/tour-hub-steps"), path.join(EDITOR, "editor/tour")];
export const EN_TOURS_PATH = path.join(repo, "lib/i18n/messages/en/tours.json");

/** Literal braces would read as ICU placeholders: quote them. */
export const icuQuote = (text) => text.replace(/(\{+[^{}]*\}+)/g, "'$1'");

/** Every tour's label and step words, in English, keyed by tour id then step id. */
export function extractTours() {
	const files = DIRS.flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".ts")).map((f) => path.join(d, f)));
	const arrays = new Map();
	const calls = [];
	const problems = [];
	const text = (n, where) => {
		if (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))) return n.text;
		if (n && ts.isParenthesizedExpression(n)) return text(n.expression, where);
		if (n && ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const a = text(n.left, where);
			const b = text(n.right, where);
			if (a !== undefined && b !== undefined) return a + b;
		}
		problems.push(`${where}: not a plain string: ${n?.getText().slice(0, 80)}`);
		return undefined;
	};
	const prop = (obj, name) =>
		obj.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === name);
	const value = (obj, name) => {
		const p = prop(obj, name);
		return p ? (ts.isPropertyAssignment(p) ? p.initializer : p.name) : undefined;
	};
	for (const file of files) {
		const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
		const visit = (n) => {
			if (ts.isVariableDeclaration(n) && n.initializer && ts.isArrayLiteralExpression(n.initializer)) {
				arrays.set(n.name.getText(), { node: n.initializer, file });
			}
			if (ts.isCallExpression(n) && n.expression.getText() === "createTour" && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
				calls.push({ obj: n.arguments[0], file });
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
	}
	const out = {};
	for (const { obj, file } of calls) {
		const rel = path.relative(repo, file);
		const id = text(value(obj, "id"), rel);
		const stepsExpr = value(obj, "steps");
		const arr = stepsExpr && ts.isArrayLiteralExpression(stepsExpr) ? { node: stepsExpr, file } : arrays.get(stepsExpr?.getText());
		if (!arr) {
			problems.push(`${rel}: tour ${id}: steps not found`);
			continue;
		}
		const steps = {};
		for (const el of arr.node.elements) {
			const where = path.relative(repo, arr.file);
			if (!ts.isObjectLiteralExpression(el)) {
				problems.push(`${where}: a step that is not an object literal`);
				continue;
			}
			const sid = text(value(el, "id"), where);
			if (steps[sid]) problems.push(`${where}: tour ${id} has two steps "${sid}"`);
			const entry = { title: text(value(el, "title"), `${where}#${sid}`), description: text(value(el, "description"), `${where}#${sid}`) };
			const tips = value(el, "tips");
			if (tips) {
				if (ts.isArrayLiteralExpression(tips)) entry.tips = Object.fromEntries(tips.elements.map((t, i) => [String(i), text(t, `${where}#${sid}`)]));
				else problems.push(`${where}#${sid}: tips is not an array literal`);
			}
			// The Claude artifact's own words for the step (TourStep.artifact).
			const alt = value(el, "artifact");
			if (alt) {
				if (!ts.isObjectLiteralExpression(alt)) problems.push(`${where}#${sid}: artifact is not an object literal`);
				else {
					const words = {};
					for (const key of ["title", "description"]) {
						const v = value(alt, key);
						if (v) words[key] = text(v, `${where}#${sid}`);
					}
					const altTips = value(alt, "tips");
					if (altTips && ts.isArrayLiteralExpression(altTips)) words.tips = Object.fromEntries(altTips.elements.map((t, i) => [String(i), text(t, `${where}#${sid}`)]));
					entry.artifact = words;
				}
			}
			for (const key of ["actionLabel", "loopLabel", "exitLabel"]) {
				const v = value(el, key);
				if (v) entry[key] = text(v, `${where}#${sid}`);
			}
			steps[sid] = entry;
		}
		if (out[id]) problems.push(`two tours with id "${id}"`);
		out[id] = { label: text(value(obj, "label"), rel), steps };
	}
	return { tours: out, problems };
}

/** The en messages file for `tours`: braces quoted for ICU. */
export function toMessages(tours) {
	const walk = (v) => (typeof v === "string" ? icuQuote(v) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])));
	return walk(tours);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	const { tours, problems } = extractTours();
	if (problems.length) {
		console.error(problems.join("\n"));
		process.exit(1);
	}
	const json = `${JSON.stringify(toMessages(tours), null, "\t")}\n`;
	if (process.argv.includes("--write")) writeFileSync(EN_TOURS_PATH, json);
	else process.stdout.write(json);
}
