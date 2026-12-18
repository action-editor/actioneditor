// Import boundaries between the repo's top-level parts (docs/ARCHITECTURE.md, "Import rules").
//
// Each rule names the files it covers (`from`), the paths they may not import (`forbid`) and, as a
// ratchet, the files that broke it when the rule was added (`existing`). `crossFolder` forbids
// imports between sibling folders (one integration's files from another's). `forbidCalls` lists
// code patterns (regular expressions) the files may not contain, for a rule about a call rather
// than an import (only account storage calls `supabase.storage`). A new file that breaks a
// rule fails; a listed file that no longer breaks it fails too, so the list only shrinks: delete
// its line. Rules live in scripts/import-boundaries.json; test/import-boundaries.test.ts runs this.
//
//   node scripts/import-boundaries.mjs            report every violation
//   node scripts/import-boundaries.mjs --write    rewrite each rule's `existing` list (only when
//                                                  adding a rule, never to let new code through)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RULES_FILE = path.join(root, "scripts/import-boundaries.json");

const ALIASES = [
	["@actioneditor/core", "packages/actioneditor-core/src"],
	["@actioneditor/ui", "packages/actioneditor-ui/src"],
	["@/", ""],
];
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|mts)$/;
const SKIP = /(^|\/)(node_modules|dist|\.next[^/]*)\//;
// `import x from "y"`, `export … from "y"`, `import("y")`, `require("y")`, `import "y"`.
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(["'])([^"'\n]+)\1/gm;

/** The repo-relative path an import points at (without resolving the extension), or null for a package. */
export function target(file, spec) {
	if (spec.startsWith(".")) return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
	for (const [alias, to] of ALIASES) {
		if (spec === alias || spec.startsWith(alias.endsWith("/") ? alias : `${alias}/`)) {
			return path.posix.join(to, spec.slice(alias.length).replace(/^\//, "")) || ".";
		}
	}
	return null;
}

/** "lib/**" matches anything under lib/; "*" stays inside one folder. */
const glob = (g) =>
	new RegExp(
		`^${g
			.split("**")
			.map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
			.join(".*")
			.replace(/\.\*\//g, "(?:.*/)?")}$`,
	);

export function loadRules() {
	return JSON.parse(fs.readFileSync(RULES_FILE, "utf8"));
}

/** Every file that breaks each rule now: { [rule name]: { file: [forbidden targets] } }. */
export function violations(rules = loadRules().rules) {
	const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((f) => f && CODE.test(f) && !SKIP.test(f));
	const out = {};
	for (const rule of rules) {
		const from = rule.from.map(glob);
		const except = (rule.except ?? []).map(glob);
		const forbid = (rule.forbid ?? []).map(glob);
		// "crossFolder": "integrations" — a file in integrations/a/ may not import integrations/b/.
		const cross = rule.crossFolder;
		const folderOf = (p) => (cross && p.startsWith(`${cross}/`) ? p.split("/")[1] : null);
		const allow = (rule.allow ?? []).map(glob);
		const calls = (rule.forbidCalls ?? []).map((c) => ({ text: c, re: new RegExp(c) }));
		const found = {};
		for (const file of files) {
			if (!from.some((r) => r.test(file)) || except.some((r) => r.test(file))) continue;
			const abs = path.join(root, file);
			if (!fs.existsSync(abs)) continue;
			const src = fs.readFileSync(abs, "utf8");
			const hits = new Set();
			for (const m of src.matchAll(SPEC)) {
				const t = target(file, m[2]);
				if (t === null) continue;
				const crossed = cross && t.split("/").length > 2 && folderOf(t) && folderOf(t) !== folderOf(file);
				if ((crossed || forbid.some((r) => r.test(t))) && !allow.some((r) => r.test(t))) hits.add(t);
			}
			for (const c of calls) if (c.re.test(src)) hits.add(`a call matching /${c.text}/`);
			if (hits.size) found[file] = [...hits].sort();
		}
		out[rule.name] = found;
	}
	return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const config = loadRules();
	const now = violations(config.rules);
	if (process.argv.includes("--write")) {
		for (const rule of config.rules) rule.existing = Object.keys(now[rule.name]).sort();
		fs.writeFileSync(RULES_FILE, `${JSON.stringify(config, null, "\t")}\n`);
	}
	for (const rule of config.rules) {
		const files = Object.keys(now[rule.name]);
		console.log(`${rule.name}: ${files.length} file(s)`);
		for (const f of files) console.log(`  ${f} → ${now[rule.name][f].join(", ")}`);
	}
}
