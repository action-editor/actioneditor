// Move lib/'s loose files into one folder per feature.
//
//   lib/<p>-<name>.ts(x)   → lib/<p>/<name>.ts(x)
//   lib/<p>.ts(x)          → lib/<p>/index.ts(x)     (so "@/lib/<p>" imports keep working)
//   lib/<p>-<name>/        → lib/<p>/<name>/         (folders that share the prefix)
//
// Rewrites relative imports whose file or target moved, "@/lib/..." imports and lib/ path strings in
// code, tests, configs and docs. Applied migrations, public/ and salad-worker/ are left alone. Every
// move is appended to scripts/repo-organization/moves.json (old path → new path) for tests and tools
// that must follow old paths, such as citations in applied migrations.
//
// Usage: node scripts/repo-organization/lib-feature-folders.mjs <repo root> <prefix> [--dry]
//        node scripts/repo-organization/lib-feature-folders.mjs <repo root> <map.json> [--dry]
// A map is {"lib/old.ts": "lib/folder/new.ts", ...} for files no prefix rule fits.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2]);
const prefix = process.argv[3];
const dry = process.argv.includes("--dry");
const mapFile = prefix?.endsWith(".json") ? path.resolve(prefix) : null;
if (!prefix || (!mapFile && !/^[a-z0-9-]+$/.test(prefix))) throw new Error("usage: <repo root> <prefix | map.json> [--dry]");

const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const fileSet = new Set(files);
const dirSet = new Set();
for (const f of files) { let d = path.posix.dirname(f); while (d !== ".") { dirSet.add(d); d = path.posix.dirname(d); } }

// What moves.
const DIR_MOVES = {};
const FILE_MOVES = {};
const dest = `lib/${prefix}`;
if (mapFile) {
	for (const [from, to] of Object.entries(JSON.parse(fs.readFileSync(mapFile, "utf8")))) {
		if (!fileSet.has(from)) throw new Error(`${from} is not a tracked file`);
		if (path.posix.extname(from) !== path.posix.extname(to)) throw new Error(`${from} → ${to} changes the extension`);
		FILE_MOVES[from] = to;
	}
}
for (const f of mapFile ? [] : files) {
	if (!f.startsWith("lib/") || f.indexOf("/", 4) !== -1) continue;
	const base = f.slice(4);
	const m = new RegExp(`^${prefix}(?:-(.+))?\\.(tsx?)$`).exec(base);
	if (m) FILE_MOVES[f] = `${dest}/${m[1] ?? "index"}.${m[2]}`;
}
for (const d of mapFile ? [] : dirSet) {
	const m = new RegExp(`^lib/${prefix}-([^/]+)$`).exec(d);
	if (m) DIR_MOVES[d] = `${dest}/${m[1]}`;
}
// Collisions with what is already in lib/<prefix>/.
const targets = new Set([...Object.values(FILE_MOVES), ...Object.values(DIR_MOVES)]);
for (const t of targets) {
	if (fileSet.has(t) || dirSet.has(t)) throw new Error(`${t} already exists`);
	const stem = t.replace(/\.tsx?$/, "");
	if (dirSet.has(stem) || fileSet.has(`${stem}.ts`) || fileSet.has(`${stem}.tsx`)) {
		if (!Object.keys(FILE_MOVES).includes(`${stem}.ts`)) throw new Error(`${t} would shadow ${stem}`);
	}
}
if (fileSet.has(`${dest}.ts`) && dirSet.has(dest)) throw new Error(`${dest}.ts and ${dest}/ both exist`);

function mapPath(rel) {
	if (FILE_MOVES[rel]) return FILE_MOVES[rel];
	for (const [from, to] of Object.entries(DIR_MOVES)) if (rel === from || rel.startsWith(`${from}/`)) return to + rel.slice(from.length);
	return rel;
}
const EXTS = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".css", ".json", "/index.ts", "/index.tsx", "/index.js"];
function resolved(t) {
	for (const e of EXTS) if (fileSet.has(t + e)) return e;
	return dirSet.has(t) ? "" : null;
}
/** The new extension-less path for an extension-less target, or null if it does not resolve. */
function mapTarget(t) {
	const e = resolved(t);
	if (e === null) return null;
	const full = t + e;
	if (FILE_MOVES[full]) {
		const to = FILE_MOVES[full];
		const stem = e === "" ? to : to.slice(0, to.length - e.length);
		return stem.replace(/\/index$/, "");
	}
	return mapPath(t);
}
// lib/<old> written as a path anywhere (imports via @/, comments, test reads, docs).
const textMoves = [
	...Object.entries(FILE_MOVES).flatMap(([from, to]) => [
		[from, to],
		[from.replace(/\.tsx?$/, ""), to.replace(/\.tsx?$/, "").replace(/\/index$/, "")],
	]),
	...Object.entries(DIR_MOVES),
].sort((a, b) => b[0].length - a[0].length);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Longest first, so "lib/ghl-link.ts" wins over "lib/ghl-link", and "lib/ghl" never eats "lib/ghl-x".
const textRe = new RegExp(String.raw`(?<![\w.-])(${textMoves.map(([f]) => esc(f)).join("|")})(?![\w-])`, "g");
const textMap = new Map(textMoves);

const CODE = /\.(ts|tsx|js|mjs|cjs|jsx|mts|css)$/;
const TEXT = /\.(ts|tsx|js|mjs|cjs|jsx|mts|css|md|mdx|json|ya?ml|sh|txt|toml|py)$|(^|\/)(AGENTS|CLAUDE|README)[^/]*$|^\.githooks\//;
const SKIP = /(^|\/)node_modules\/|^supabase\/migrations\/|^public\/|^salad-worker\/|package-lock\.json$|pnpm-lock\.yaml$|(^|\/)dist\/|^THIRD-PARTY-LICENSES\.txt$|^scripts\/repo-organization\/moves\.json$|^docs\/plans\/repo-organization\.md$/;

const relSpec = /(["'`])(\.\.?\/[^"'`\s]*)\1/g;
const edits = [];
for (const f of files) {
	if (SKIP.test(f) || !TEXT.test(f)) continue;
	const abs = path.join(root, f);
	if (!fs.existsSync(abs)) continue;
	const src = fs.readFileSync(abs, "utf8");
	const nf = mapPath(f);
	let out = src;
	if (CODE.test(f)) {
		out = out.replace(relSpec, (m, q, spec) => {
			const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec.replace(/\/$/, "")));
			if (target.startsWith("..")) return m;
			const nt = mapTarget(target);
			if (nt === null || (nt === target && nf === f)) return m;
			let ns = path.posix.relative(path.posix.dirname(nf), nt) || ".";
			if (!ns.startsWith(".")) ns = `./${ns}`;
			if (spec.endsWith("/")) ns += "/";
			return ns === spec ? m : `${q}${ns}${q}`;
		});
	}
	out = out.replace(textRe, (m) => {
		const to = textMap.get(m);
		return to ?? m;
	});
	if (out !== src) edits.push({ f, nf, out });
}
const moved = Object.keys(FILE_MOVES).length + Object.keys(DIR_MOVES).length;
console.log(`${prefix}: ${Object.keys(FILE_MOVES).length} files, ${Object.keys(DIR_MOVES).length} folders, ${edits.length} files edited`);
if (dry) {
	for (const [a, b] of [...Object.entries(FILE_MOVES), ...Object.entries(DIR_MOVES)]) console.log(`  ${a} → ${b}`);
	process.exit(0);
}
if (!moved) process.exit(0);
for (const to of [...Object.values(FILE_MOVES), ...Object.values(DIR_MOVES)]) fs.mkdirSync(path.join(root, path.posix.dirname(to)), { recursive: true });
for (const [from, to] of Object.entries(DIR_MOVES)) execFileSync("git", ["mv", from, to], { cwd: root });
for (const [from, to] of Object.entries(FILE_MOVES)) execFileSync("git", ["mv", from, to], { cwd: root });
for (const e of edits) fs.writeFileSync(path.join(root, e.nf), e.out);
const movesFile = path.join(root, "scripts/repo-organization/moves.json");
const moves = fs.existsSync(movesFile) ? JSON.parse(fs.readFileSync(movesFile, "utf8")) : {};
for (const [a, b] of [...Object.entries(FILE_MOVES), ...Object.entries(DIR_MOVES)]) moves[a] = b;
fs.writeFileSync(movesFile, `${JSON.stringify(moves, null, "\t")}\n`);
console.log("done");
