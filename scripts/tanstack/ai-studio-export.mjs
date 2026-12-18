#!/usr/bin/env node
/**
 * Writes this app into a HighLevel AI Studio project's repository, in the
 * shape AI Studio builds.
 *
 *   node scripts/tanstack/ai-studio-export.mjs <target-dir>
 *   node scripts/tanstack/ai-studio-export.mjs <target-dir> --offline   no npm registry look-ups
 *   node scripts/tanstack/ai-studio-export.mjs <target-dir> --verbose   name each file written
 *   node scripts/tanstack/ai-studio-export.mjs <target-dir> --overwrite replace files changed in the target by hand
 *   node scripts/tanstack/ai-studio-export.mjs <target-dir> --keep-remote-assets
 *                                                    ship the committed list of large files, do not rebuild it
 *
 * AI Studio cannot take an existing repository: each project makes its own,
 * and builds it with bun and its own Vite wrapper
 * (`@leadconnector/vite-tanstack-config`, which supplies TanStack Start,
 * React, Tailwind and the Workers build). So the target is a clone of that
 * repository, and this script fills it from the app, again each time the app
 * changes. It is safe to run twice: the second run changes nothing.
 *
 * What the target keeps (AI Studio's own): `.git`, `.vibe/`, `bunfig.toml`,
 * `AGENTS.md`, `bun.lock`, and any file this script does not name below.
 *
 * What this script owns in the target, and replaces whole:
 *   - the folders in TREES, the files in FILES and GLOBS (copied from the app;
 *     a file gone from the app is removed from the target),
 *   - `public/` (only what scripts/tanstack/asset-split.json says to ship),
 *   - `package.json`, `vite.config.ts`, `vite.app.mts`, `tsconfig.json`,
 *     `tsconfig.app.json` (written here),
 *   - one marked block in `.gitignore`.
 *
 * Never copied: `.env*`, `node_modules`, build output, tests.
 *
 * Changes made in the target by hand (or by AI Studio's assistant) to a file
 * this script owns would be lost. Each run leaves a record of what it wrote
 * (`.action-editor-export.json`: path and a short hash), and the next run
 * compares the target with it before writing anything: a file changed since,
 * or a new file in a folder this script replaces, is listed and the run stops
 * with exit code 3. `--overwrite` goes ahead and replaces them. Changes that
 * should last belong in the app's repository (a fork), not in the target.
 *
 * It ends by scanning everything it wrote for strings that look like secrets
 * (and for the values in this checkout's `.env.local`, which it compares
 * without ever printing) and exits 1 if it finds one: AI Studio blocks a push
 * that carries a secret, and so should we, earlier.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeRemoteManifest } from "./asset-split-check.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const offline = args.includes("--offline");
const verbose = args.includes("--verbose");
const overwrite = args.includes("--overwrite");
const keepRemoteAssets = args.includes("--keep-remote-assets");
const targetArg = args.find((a) => !a.startsWith("--"));
if (!targetArg) {
	console.error("usage: node scripts/tanstack/ai-studio-export.mjs <target-dir> [--offline]");
	process.exit(2);
}
const TARGET = resolve(targetArg);
if (TARGET === ROOT || TARGET.startsWith(ROOT + sep)) {
	console.error("The target must be outside this repository.");
	process.exit(2);
}

// ---------------------------------------------------------------------------
// What is copied
// ---------------------------------------------------------------------------

/** Folders copied whole. Everything the server and the pages import lives in these. */
const TREES = [
	"app",
	"components",
	"integrations",
	"lib",
	"packages",
	"sites",
	"src",
	"types",
	// Read at build time into the server bundle (RUNTIME_FILES in vite.config.mts).
	"third-party",
	"docs/mcp",
	"docs/developers",
	// The dependency patch package.json names.
	"patches",
	// The route generator runs in the target after the copy.
	"scripts/tanstack",
];

/** Single files. */
const FILES = [
	"proxy.ts",
	"tsconfig.base.json",
	"LICENSE",
	"THIRD-PARTY-LICENSES.txt",
	// Read at build time like docs/developers: the plugin guide at /plugins/docs.
	"docs/PLUGINS.md",
	"scripts/summer-holiday-template.json",
];

/** Worker modules lib/ imports from outside itself: `folder/*.ext`, one level. */
const GLOBS = [
	["workers/gpu-panel", ".mjs"],
	["workers/ai-image-video/src", ".mjs"],
];

/** Names never copied, wherever they are. */
const SKIP_NAMES = new Set([
	"node_modules",
	"__tests__",
	"dist",
	"dist-ssr",
	".output",
	".nitro",
	".vercel",
	".wrangler",
	".tanstack",
	".turbo",
	".DS_Store",
	"tsconfig.tsbuildinfo",
]);
/** Whole paths never copied (relative to the repository). */
const SKIP_PATHS = new Set(["packages/actioneditor-core/src/test", "scripts/tanstack/ai-studio-export.mjs"]);
const skipName = (name) =>
	SKIP_NAMES.has(name) ||
	name.startsWith(".env") ||
	name === ".dev.vars" ||
	/\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
	/\.(log|local|pem|key|p12|pfx)$/.test(name);

/** Without scripts/tanstack/asset-split.json: only small top-level files of public/. */
const FALLBACK_PUBLIC_MAX_BYTES = 300 * 1024;

/**
 * Dependencies the AI Studio build has no use for: tools for testing, linting,
 * the database and other hosts.
 */
const DROP_DEPENDENCIES = new Set([
	"eslint-config-next",
	"@playwright/test",
	"@axe-core/playwright",
	"@biomejs/biome",
	"dotenv-cli",
	"supabase",
	"wrangler",
	"tsx",
	"electron",
	"electron-builder",
]);

/** What AI Studio's template has that the app does not: its Vite wrapper and what the wrapper needs installed. */
const WRAPPER = "@leadconnector/vite-tanstack-config";
const WRAPPER_VERSION = "0.3.3";
const WRAPPER_PEERS = { "vite-tsconfig-paths": "^6.0.2" };

/**
 * The typecheck that gates an AI Studio build runs the target's
 * tsconfig.json. The app's own check (`pnpm exec tsc --noEmit` here, a CI
 * gate) needs about 12 GB of memory, which that build does not have. So the
 * exported tsconfig.json checks only the files below, picked because they
 * import nothing or almost nothing: a file's imports are checked with it, so
 * anything reaching lib/ or a page would bring the whole app in. It proves the
 * compiler and its settings work in the target, and nothing about the app.
 * The app's full settings are exported as tsconfig.app.json for editors and
 * for anyone who wants to run the full check there by hand
 * (`tsc --noEmit -p tsconfig.app.json`, with the memory).
 */
const TYPECHECKED = ["src/json.ts", "src/search.ts", "src/address-query.ts", "src/font-links.ts"];

const BEGIN = "# ai-studio-export: begin (written by scripts/tanstack/ai-studio-export.mjs)";
const END = "# ai-studio-export: end";

// ---------------------------------------------------------------------------
// Copying
// ---------------------------------------------------------------------------

const written = new Map(); // target-relative path -> size
const notesEarly = [];
let changed = 0;
let removed = 0;

function walk(dir, base, out = []) {
	let names;
	try {
		names = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of names) {
		if (skipName(entry.name)) continue;
		const rel = base ? `${base}/${entry.name}` : entry.name;
		if (SKIP_PATHS.has(rel)) continue;
		const full = join(dir, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) walk(full, rel, out);
		else if (entry.isFile()) out.push(rel);
	}
	return out;
}

function sameBytes(a, b) {
	try {
		const sa = statSync(a);
		const sb = statSync(b);
		if (sa.size !== sb.size) return false;
		return readFileSync(a).equals(readFileSync(b));
	} catch {
		return false;
	}
}

function put(rel, from) {
	const to = join(TARGET, rel);
	if (!sameBytes(from, to)) {
		mkdirSync(dirname(to), { recursive: true });
		copyFileSync(from, to);
		changed++;
		if (verbose) console.log(`  wrote ${rel}`);
	}
	written.set(rel, statSync(from).size);
}

function putText(rel, text) {
	const to = join(TARGET, rel);
	let current = null;
	try {
		current = readFileSync(to, "utf8");
	} catch {}
	if (current !== text) {
		mkdirSync(dirname(to), { recursive: true });
		writeFileSync(to, text);
		changed++;
		if (verbose) console.log(`  wrote ${rel}`);
	}
	written.set(rel, Buffer.byteLength(text));
}

/** Files of the target under `rel` that this run did not write are removed. node_modules (bun's) stay. */
function prune(rel, keep = () => false) {
	const dir = join(TARGET, rel);
	let names;
	try {
		names = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of names) {
		if (entry.name === "node_modules") continue;
		const child = `${rel}/${entry.name}`;
		if (entry.isDirectory()) {
			prune(child, keep);
			try {
				if (readdirSync(join(TARGET, child)).length === 0) rmSync(join(TARGET, child), { recursive: true });
			} catch {}
		} else if (!written.has(child) && !keep(child)) {
			rmSync(join(TARGET, child));
			removed++;
		}
	}
}

mkdirSync(TARGET, { recursive: true });

// ---------------------------------------------------------------------------
// Changes made in the target since the last export
// ---------------------------------------------------------------------------

/** The record of the last export, at the target's root: `{ files: { <path>: <short hash> } }`. */
const RECORD = ".action-editor-export.json";
/** Files the target's own build rewrites inside the folders this script owns. */
const REBUILT_IN_TARGET = new Set(["src/routeTree.gen.ts"]);

function shortHash(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

/** AI Studio's own files inside the folders this script replaces: kept, never listed as changes. */
function keepInTarget(rel) {
	return (
		// AI Studio's dev server writes this one into src/ itself.
		rel === "src/tailwind.config.vibe.json" || rel === "src/start.ts" || rel.startsWith("src/lib/") || rel.startsWith("src/integrations/")
	);
}

const OWNED_FOLDERS = [...new Set([...TREES, ...GLOBS.map(([folder]) => folder), "public"])];

{
	let record = null;
	try {
		record = JSON.parse(readFileSync(join(TARGET, RECORD), "utf8"));
	} catch {}
	if (!record || typeof record.files !== "object" || record.files === null) {
		notesEarly.push("no record of an earlier export in the target, so changes made there by hand could not be looked for");
	} else {
		const edited = [];
		const added = [];
		for (const [rel, hash] of Object.entries(record.files)) {
			if (REBUILT_IN_TARGET.has(rel)) continue;
			const file = join(TARGET, rel);
			if (existsSync(file) && shortHash(file) !== hash) edited.push(rel);
		}
		for (const top of OWNED_FOLDERS) {
			for (const rel of walk(join(TARGET, top), top)) {
				if (rel in record.files || keepInTarget(rel) || REBUILT_IN_TARGET.has(rel)) continue;
				added.push(rel);
			}
		}
		if (edited.length || added.length) {
			const say = overwrite ? console.log : console.error;
			say(`\n${overwrite ? "REPLACING" : "STOPPED:"} ${edited.length + added.length} file(s) changed in the target since the last export${overwrite ? " (--overwrite)" : ""}.`);
			for (const rel of edited.sort().slice(0, 100)) say(`  changed  ${rel}`);
			for (const rel of added.sort().slice(0, 100)) say(`  added    ${rel}`);
			if (edited.length + added.length > 200) say("  … and more");
			if (!overwrite) {
				console.error("\nThis export would replace the changed files and remove the added ones. Nothing was written.");
				console.error("To keep a change, make it in the app's repository (your fork) and export from there.");
				console.error("To go ahead and lose them, run again with --overwrite.");
				process.exit(3);
			}
		}
	}
}

// The list of heavy files the target's /setup page copies into its storage,
// with their hashes: brought up to date in the app first, then copied with
// scripts/tanstack like any other file there.
if (!keepRemoteAssets && writeRemoteManifest()) {
	console.log("  scripts/tanstack/remote-assets.json updated in the app: commit it, and publish the files with");
	console.log("  scripts/tanstack/publish-editor-files.py before pushing, or /setup cannot copy them");
}

for (const tree of TREES) {
	const from = join(ROOT, tree);
	if (!existsSync(from)) {
		console.error(`Missing in the app: ${tree}`);
		process.exit(1);
	}
	for (const rel of walk(from, tree)) {
		// A workspace package's package.json is written below, with pinned versions.
		if (/^packages\/[^/]+\/package\.json$/.test(rel)) continue;
		put(rel, join(ROOT, rel));
	}
}
for (const file of FILES) put(file, join(ROOT, file));
for (const [folder, ext] of GLOBS) {
	for (const name of readdirSync(join(ROOT, folder)).sort()) {
		if (name.endsWith(ext) && !skipName(name)) put(`${folder}/${name}`, join(ROOT, folder, name));
	}
}

// ---------------------------------------------------------------------------
// public/
// ---------------------------------------------------------------------------

/** `**`, `*`, `?` and `{a,b}`, matched against a path relative to public/. */
function globToRegExp(glob) {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else out += ".*";
			} else out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else if (c === "{") {
			const close = glob.indexOf("}", i);
			if (close < 0) out += "\\{";
			else {
				out += `(?:${glob
					.slice(i + 1, close)
					.split(",")
					.map((part) => globToRegExp(part).source.slice(1, -1))
					.join("|")})`;
				i = close;
			}
		} else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

const publicReport = { mode: "", shipped: 0, shippedBytes: 0, remote: 0, remoteBytes: 0, unlisted: [] };
{
	const splitFile = join(ROOT, "scripts/tanstack/asset-split.json");
	const all = walk(join(ROOT, "public"), "");
	let ships;
	if (existsSync(splitFile)) {
		const split = JSON.parse(readFileSync(splitFile, "utf8"));
		const ship = (split.ship ?? []).map(globToRegExp);
		const remote = (split.remote ?? []).map(globToRegExp);
		publicReport.mode = "scripts/tanstack/asset-split.json";
		ships = (rel) => {
			const size = statSync(join(ROOT, "public", rel)).size;
			// A file named by both lists is served from elsewhere: shipping is the costly side.
			if (remote.some((re) => re.test(rel))) {
				publicReport.remote++;
				publicReport.remoteBytes += size;
				return false;
			}
			if (ship.some((re) => re.test(rel))) return true;
			publicReport.unlisted.push([rel, size]);
			return false;
		};
	} else {
		publicReport.mode = `no asset-split.json: top-level files under ${FALLBACK_PUBLIC_MAX_BYTES / 1024} KB only`;
		ships = (rel) => {
			const size = statSync(join(ROOT, "public", rel)).size;
			if (!rel.includes("/") && size < FALLBACK_PUBLIC_MAX_BYTES) return true;
			publicReport.remote++;
			publicReport.remoteBytes += size;
			return false;
		};
	}
	for (const rel of all) {
		if (!ships(rel)) continue;
		put(`public/${rel}`, join(ROOT, "public", rel));
		publicReport.shipped++;
		publicReport.shippedBytes += statSync(join(ROOT, "public", rel)).size;
	}
}

// ---------------------------------------------------------------------------
// package.json
// ---------------------------------------------------------------------------

/**
 * pnpm-lock.yaml, as far as this script needs it: what each workspace's
 * dependencies resolved to, and every version of every package in the tree.
 */
function readLock() {
	const lines = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8").split("\n");
	const importers = {};
	const versions = new Map();
	let section = "";
	let importer = null;
	let dep = null;
	const unquote = (s) => s.replace(/^'(.*)'$/, "$1");
	for (const line of lines) {
		if (/^\S/.test(line)) {
			section = line.replace(/:$/, "");
			continue;
		}
		if (section === "importers") {
			let m = /^ {2}(\S.*):$/.exec(line);
			if (m) {
				importer = importers[unquote(m[1])] = {};
				continue;
			}
			m = /^ {6}(\S.*):$/.exec(line);
			if (m && importer) {
				dep = unquote(m[1]);
				continue;
			}
			m = /^ {8}version: (.+)$/.exec(line);
			if (m && importer && dep) importer[dep] = unquote(m[1]).replace(/\(.*$/, "");
		} else if (section === "packages") {
			const m = /^ {2}(\S.*):$/.exec(line);
			if (!m) continue;
			const key = unquote(m[1]);
			const at = key.lastIndexOf("@");
			if (at <= 0) continue;
			const name = key.slice(0, at);
			if (!versions.has(name)) versions.set(name, new Set());
			versions.get(name).add(key.slice(at + 1));
		}
	}
	return { importers, versions };
}

const lock = readLock();
const app = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const notes = [];

/** A range becomes the version pnpm resolved; a link, alias or URL stays as written. */
function pinned(deps, resolved, where) {
	const out = {};
	for (const [name, spec] of Object.entries(deps ?? {})) {
		if (DROP_DEPENDENCIES.has(name)) continue;
		if (/^(workspace:|npm:|https?:|file:|link:|git)/.test(spec)) {
			out[name] = spec;
			continue;
		}
		const version = resolved?.[name];
		if (!version || !/^\d/.test(version)) {
			notes.push(`${where}: ${name} has no resolved version in pnpm-lock.yaml; kept "${spec}"`);
			out[name] = spec;
		} else out[name] = version;
	}
	return out;
}

/**
 * bun's `overrides` name a package, never "this package where a dependent asks
 * for that range" as pnpm's do. A ranged override is carried over only when
 * pnpm's tree ended with exactly one version of the package, which then holds
 * for every dependent. The others are reported and left to bun's resolver.
 */
function overrides() {
	const out = {};
	const dropped = [];
	for (const [key, value] of Object.entries(app.pnpm?.overrides ?? {})) {
		const at = key.lastIndexOf("@");
		const ranged = at > 0;
		const name = ranged ? key.slice(0, at) : key;
		const found = [...(lock.versions.get(name) ?? [])];
		if (found.length === 1) out[name] = found[0];
		else if (!ranged && /^\d/.test(value)) out[name] = value;
		else dropped.push(`${key} → ${value} (${found.length ? `pnpm has ${found.sort().join(", ")}` : "not in the tree"})`);
	}
	return { out, dropped };
}

/**
 * bunfig.toml in an AI Studio project refuses a version published in the last
 * 24 hours. A pinned version that young is swapped for the newest older one
 * of the same major, so the install does not fail on the day of a release.
 */
async function ageGuard(deps, where) {
	if (offline) return;
	const cutoff = Date.now() - 36 * 3600 * 1000;
	const names = Object.keys(deps).filter((name) => /^\d/.test(deps[name]));
	const parse = (v) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : null);
	const older = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
	let failed = 0;
	const check = async (name) => {
		try {
			const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}`, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(20000),
			});
			if (!res.ok) throw new Error(String(res.status));
			const time = (await res.json()).time ?? {};
			const at = Date.parse(time[deps[name]] ?? "");
			if (!at || at < cutoff) return;
			const want = parse(deps[name]);
			const candidates = Object.keys(time)
				.map((v) => [v, parse(v)])
				.filter(([v, p]) => p && want && p[0] === want[0] && Date.parse(time[v]) < cutoff && older(p, want) < 0)
				.sort((a, b) => older(b[1], a[1]));
			if (candidates.length === 0) {
				notes.push(`${where}: ${name}@${deps[name]} is under a day old and has no older version of its major`);
				return;
			}
			notes.push(`${where}: ${name} ${deps[name]} is under a day old; using ${candidates[0][0]}`);
			deps[name] = candidates[0][0];
		} catch {
			failed++;
		}
	};
	for (let i = 0; i < names.length; i += 12) await Promise.all(names.slice(i, i + 12).map(check));
	if (failed) notes.push(`${where}: could not ask the npm registry about ${failed} package(s); their ages are unchecked`);
}

let existing = {};
try {
	existing = JSON.parse(readFileSync(join(TARGET, "package.json"), "utf8"));
} catch {}

const dependencies = pinned(app.dependencies, lock.importers["."], "package.json");
const devDependencies = {
	...pinned(app.devDependencies, lock.importers["."], "package.json"),
	[WRAPPER]: WRAPPER_VERSION,
	...WRAPPER_PEERS,
};
await ageGuard(dependencies, "package.json");
await ageGuard(devDependencies, "package.json");

const { out: overrideMap, dropped: droppedOverrides } = overrides();
const patched = {};
for (const [key, file] of Object.entries(app.pnpm?.patchedDependencies ?? {})) {
	if (existsSync(join(ROOT, file))) patched[key] = file;
}

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const pkg = {
	// The name AI Studio gave the project stays.
	name: existing.name ?? "tanstack_start_ts",
	private: true,
	type: "module",
	workspaces: ["packages/*"],
	scripts: {
		dev: "vite dev",
		build: "vite build",
		"build:dev": "vite build --mode development",
		preview: "vite preview",
		// The server routes under src/routes are written from app/**/route.ts.
		"routes:generate": "node scripts/tanstack/generate-server-routes.mjs",
	},
	overrides: sorted(overrideMap),
	patchedDependencies: patched,
	dependencies: sorted(dependencies),
	devDependencies: sorted(devDependencies),
};
if (Object.keys(patched).length === 0) delete pkg.patchedDependencies;
putText("package.json", `${JSON.stringify(pkg, null, 2)}\n`);

// The workspace packages: same file, with the versions pnpm resolved and
// without the test tooling (their tests are not exported).
for (const name of readdirSync(join(ROOT, "packages")).sort()) {
	const file = `packages/${name}/package.json`;
	if (!existsSync(join(ROOT, file))) continue;
	const source = JSON.parse(readFileSync(join(ROOT, file), "utf8"));
	const deps = pinned(source.dependencies, lock.importers[`packages/${name}`], file);
	await ageGuard(deps, file);
	const { devDependencies: _dev, scripts: _scripts, ...rest } = source;
	putText(file, `${JSON.stringify({ ...rest, dependencies: sorted(deps) }, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// vite.config.ts, tsconfig.json
// ---------------------------------------------------------------------------

put("vite.app.mts", join(ROOT, "vite.config.mts"));
// The project's README is the guide to setting up an install like it.
put("README.md", join(ROOT, "docs/self-host-ai-studio.md"));
// The whole database in one file (scripts/tanstack/schema-file.mjs), for the
// project's Cloud: AI Studio does not run migration files.
put("supabase/schema.sql", join(ROOT, "supabase/schema.sql"));
// The migrations an install already set up still needs, which its /setup
// page runs (lib/setup/upgrades.ts): those newer than UPGRADE_FLOOR. Kept
// apart from supabase/migrations/, which is AI Studio's assistant's own.
{
	const floor = /UPGRADE_FLOOR = "(\d{14})"/.exec(readFileSync(join(ROOT, "lib/setup/upgrades.ts"), "utf8"))?.[1];
	if (!floor) throw new Error("UPGRADE_FLOOR not found in lib/setup/upgrades.ts");
	let n = 0;
	for (const name of readdirSync(join(ROOT, "supabase/migrations")).sort()) {
		const version = /^(\d{14})_.+\.sql$/.exec(name)?.[1];
		if (!version || version <= floor) continue;
		put(`supabase/upgrades/${name}`, join(ROOT, "supabase/migrations", name));
		n++;
	}
	console.log(`  supabase/upgrades: ${n} migration(s) newer than ${floor}`);
	prune("supabase/upgrades");
}

putText(
	"vite.config.ts",
	`// Written by scripts/tanstack/ai-studio-export.mjs in the app's repository. Do not edit here.
//
// AI Studio's wrapper supplies TanStack Start, React, Tailwind, tsconfig paths
// and the Workers build (Nitro). Adding any of them again breaks the build
// with duplicate plugins. The app's own Vite settings are in vite.app.mts (its
// vite.config.mts, unchanged): from it come the aliases, what the browser may
// read of the environment, the app's own plugins and the headers of static
// files.
import { defineConfig } from "@leadconnector/vite-tanstack-config";
import { loadEnv, type Plugin, type PluginOption, type UserConfig } from "vite";
import * as appConfig from "./vite.app.mts";

type AppConfig = {
	default: (env: { mode: string; command: "build" | "serve" }) => UserConfig | Promise<UserConfig>;
	/** The plugins that are the app's own, when vite.app.mts names them itself. */
	appPlugins?: () => PluginOption[];
	/** Nitro settings that hold on every host (the headers of static files). */
	nitroOptions?: Record<string, unknown>;
};
const app = appConfig as unknown as AppConfig;

const serving = process.argv.includes("dev") || process.argv.includes("serve");
const modeFlag = process.argv.indexOf("--mode");
const mode = modeFlag > 0 ? String(process.argv[modeFlag + 1]) : serving ? "development" : "production";
// The editor's heavy files (ffmpeg, AI runtimes, models, avatars: the "remote"
// list of scripts/tanstack/asset-split.json) are not in this project. They
// load from this project's own Cloud storage, public bucket \`assets\`, which
// the /setup page fills (src/routes/api/setup/assets.ts), unless the project
// sets PUBLIC_ASSET_ORIGIN itself. Cloud writes its address into .env.
// Every one is loaded with fetch() or import(), so the host needs CORS only.
{
	const fileEnv = loadEnv(mode, process.cwd(), "");
	const cloud = (process.env.SUPABASE_URL || fileEnv.SUPABASE_URL || fileEnv.VITE_SUPABASE_URL || "").replace(/[/]+$/, "");
	process.env.PUBLIC_ASSET_ORIGIN ||= fileEnv.PUBLIC_ASSET_ORIGIN || (cloud ? \`\${cloud}/storage/v1/object/public/assets\` : "");
	// An install on its own Cloud project: the browser talks to that project
	// unless the project names another (Action Editor's own install, while its
	// data is still on its first Supabase project).
	process.env.PUBLIC_SUPABASE_URL ||= fileEnv.PUBLIC_SUPABASE_URL || cloud;
	process.env.PUBLIC_SUPABASE_ANON_KEY ||=
		fileEnv.PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || fileEnv.SUPABASE_PUBLISHABLE_KEY || "";
	if (!process.env.PUBLIC_ASSET_ORIGIN) {
		console.warn("[vite.config] No Cloud address in .env: turn on Cloud, or the editor's heavy files will not load.");
	}
	// Secrets entered in AI Studio reach the server, not the build: the browser
	// reads PUBLIC_* from the page the server writes (lib/env/public-env.ts),
	// and the values above are only where the server starts from.
	process.env.AE_RUNTIME_PUBLIC_ENV ||= "1";
}
const base = await app.default({ mode, command: serving ? "serve" : "build" });

/**
 * Plugins the wrapper adds itself, by the names they register. Used only
 * while vite.app.mts does not export \`appPlugins\`: everything else in its
 * list is the app's.
 */
const FROM_WRAPPER = /^(@tailwindcss\\/vite|tailwindcss|tanstack|nitro|vite:react|vite-tsconfig-paths)/;
function ownPlugins(): PluginOption[] {
	if (app.appPlugins) return app.appPlugins();
	const flat = ((base.plugins ?? []) as unknown[]).flat(Infinity) as Array<Plugin | null | false | undefined>;
	const own = flat.filter((plugin): plugin is Plugin => !!plugin && !FROM_WRAPPER.test(plugin.name));
	console.log(\`[vite.config] the app's own plugins, picked by name: \${own.map((plugin) => plugin.name).join(", ")}\`);
	return own;
}

if (!app.nitroOptions) {
	console.warn(
		"[vite.config] vite.app.mts exports no nitroOptions: the cache and cross-origin headers of static files (STATIC_HEADERS) are not applied in this build.",
	);
}

export default defineConfig({
	// Browser errors stay in the trusted parent-frame console-log flow;
	// do not expose the bridge collector on the public sandbox tunnel.
	devServerBridge: { errorCollector: false },
	// src/server.ts is the server entry: it runs proxy.ts before the router.
	tanstackStart: { server: { entry: "server" } },
	plugins: ownPlugins(),
	// The build has a size limit (about 100 MB), so the server is minified
	// whatever vite.app.mts decides from its own host's variables.
	nitro: { ...(app.nitroOptions ?? {}), minify: true },
	vite: {
		// An AI Studio project answers on preview and published domains that are
		// not ours to list, so here every host no other site claims is the
		// Action Editor front door (sites/action-editor/host.ts).
		define: {
			...(base.define ?? {}),
			"process.env.ACTION_EDITOR_ANY_HOST": JSON.stringify("1"),
			// The server draws the same addresses the browser will ask for.
			"process.env.PUBLIC_ASSET_ORIGIN": JSON.stringify(process.env.PUBLIC_ASSET_ORIGIN),
		},
		resolve: base.resolve,
		// Worker bundles take their plugins from here (the vendored-wasm rule).
		worker: base.worker,
		css: base.css,
		environments: base.environments,
	},
});
`,
);

const baseTs = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8"));
const compilerOptions = { ...baseTs.compilerOptions };
delete compilerOptions.plugins; // editor plugins, if any
delete compilerOptions.incremental;
const banner = "Written by scripts/tanstack/ai-studio-export.mjs in the app's repository. Do not edit here.";
putText(
	"tsconfig.json",
	`${JSON.stringify(
		{
			"//": [
				banner,
				"This is the check that gates an AI Studio build, and it covers ONLY the files in `include`",
				"(and what they import). The app's full check needs about 12 GB of memory and runs in the",
				"app's own repository and CI. tsconfig.app.json has the full settings.",
			],
			compilerOptions,
			include: TYPECHECKED,
			exclude: ["node_modules", "dist"],
		},
		null,
		2,
	)}\n`,
);
putText(
	"tsconfig.app.json",
	`${JSON.stringify(
		{
			"//": [banner, "The whole app. Not run by the AI Studio build: tsc --noEmit -p tsconfig.app.json needs about 12 GB."],
			compilerOptions,
			include: ["**/*.ts", "**/*.tsx"],
			exclude: ["node_modules", "dist", ".output", ".nitro", "packages/actioneditor-editor", "packages/actioneditor-ui", "**/assembly/**", "scripts"],
		},
		null,
		2,
	)}\n`,
);
for (const file of TYPECHECKED) {
	if (!written.has(file)) {
		console.error(`TYPECHECKED names a file that was not exported: ${file}`);
		process.exit(1);
	}
}

// ---------------------------------------------------------------------------
// Remove what is gone from the app; generated routes; .gitignore
// ---------------------------------------------------------------------------

// The route generator, run in the target: one server route per app/**/route.ts.
// app/ is pruned first: a route.ts an earlier export left behind would
// otherwise get a server route here, which the build then fails to resolve.
prune("app");
{
	const run = spawnSync(process.execPath, [join(TARGET, "scripts/tanstack/generate-server-routes.mjs")], {
		cwd: TARGET,
		encoding: "utf8",
	});
	if (run.status !== 0) {
		console.error(run.stdout, run.stderr);
		console.error("The route generator failed in the target.");
		process.exit(1);
	}
	for (const rel of walk(join(TARGET, "src/routes"), "src/routes")) {
		// Only what the generator wrote is kept: any other file the app does not have goes.
		if (written.has(rel)) continue;
		const text = readFileSync(join(TARGET, rel), "utf8");
		if (text.startsWith("// GENERATED by scripts/tanstack/generate-server-routes.mjs")) written.set(rel, Buffer.byteLength(text));
	}
}

/**
 * AI Studio's own files under src/. Its "Enable Cloud" step reads
 * src/start.ts and fails with "read src/start.ts: get file: no rows in
 * result set" when the file is missing, and an earlier export removed it (the
 * app has none: Start installs the same CSRF guard by itself when the file is
 * absent). So the template's start.ts and the error page it imports are put
 * back when missing, word for word as AI Studio's boilerplate has them, and
 * after that the target's copy is AI Studio's to change: Cloud setup may
 * write to it and add files beside it, under src/lib/ or src/integrations/
 * (folders the app does not have), and a later export keeps them all.
 */
const AI_STUDIO_SEEDS = {
	"src/start.ts": `import { createStart, createCsrfMiddleware, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// Start installs this automatically when src/start.ts is absent; defining the
// file opts out, so re-add it explicitly to keep server functions protected
// from cross-site requests.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [errorMiddleware, csrfMiddleware],
}));
`,
	"src/lib/error-page.ts": `export function renderErrorPage(): string {
  return \`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>This page didn't load</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      body { font: 15px/1.5 system-ui, -apple-system, sans-serif; background: #fafafa; color: #111; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
      .card { max-width: 28rem; width: 100%; text-align: center; padding: 2rem; }
      h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
      p { color: #4b5563; margin: 0 0 1.5rem; }
      .actions { display: flex; gap: 0.5rem; justify-content: center; flex-wrap: wrap; }
      a, button { padding: 0.5rem 1rem; border-radius: 0.375rem; font: inherit; cursor: pointer; text-decoration: none; border: 1px solid transparent; }
      .primary { background: #111; color: #fff; }
      .secondary { background: #fff; color: #111; border-color: #d1d5db; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>This page didn't load</h1>
      <p>Something went wrong on our end. You can try refreshing or head back home.</p>
      <div class="actions">
        <button class="primary" onclick="location.reload()">Try again</button>
        <a class="secondary" href="/">Go home</a>
      </div>
    </div>
  </body>
</html>\`;
}
`,
};
for (const [rel, text] of Object.entries(AI_STUDIO_SEEDS)) {
	if (written.has(rel)) continue; // the app has its own: the app's wins
	const to = join(TARGET, rel);
	if (existsSync(to)) continue;
	mkdirSync(dirname(to), { recursive: true });
	writeFileSync(to, text);
	changed++;
	if (verbose) console.log(`  seeded ${rel}`);
}

for (const top of OWNED_FOLDERS) prune(top, keepInTarget);
// Folders earlier exports wrote that the repository no longer has (the workers moved to workers/).
for (const gone of ["salad-worker"]) {
	if (existsSync(join(TARGET, gone))) {
		rmSync(join(TARGET, gone), { recursive: true, force: true });
		removed++;
	}
}

/**
 * AI Studio's .gitignore ignores `dist`, `*.log` and `*.local` names
 * anywhere. Exported files are never named so (SKIP_NAMES), which keeps what
 * is on disk and what git carries the same. The block below only adds the
 * local files of a run outside AI Studio.
 */
{
	const file = join(TARGET, ".gitignore");
	let text = "";
	try {
		text = readFileSync(file, "utf8");
	} catch {}
	const block = `${BEGIN}\n.dev.vars\n.env\n.env.*\n.wrangler/\ntsconfig.tsbuildinfo\n${END}\n`;
	const start = text.indexOf(BEGIN);
	const end = text.indexOf(END);
	const next =
		start >= 0 && end > start
			? text.slice(0, start) + block + text.slice(end + END.length).replace(/^\n/, "")
			: `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${block}`;
	if (next !== text) {
		writeFileSync(file, next);
		changed++;
	}
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
	["private key", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
	["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
	["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/],
	["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{20,}\b/],
	["Stripe key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b|\bwhsec_[A-Za-z0-9]{24,}\b/],
	["Supabase secret key", /\bsb_secret_[A-Za-z0-9_-]{20,}\b|\bsbp_[a-f0-9]{40}\b/],
	["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
	["OpenAI-style key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/],
	["signed token (JWT)", /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/],
	["Hugging Face token", /\bhf_[A-Za-z0-9]{30,}\b/],
	["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
];

/** This checkout's own secret values, to look for by value. Names are reported, values never. */
function localSecrets() {
	const out = [];
	for (const name of [".env.local", ".env"]) {
		let text;
		try {
			text = readFileSync(join(ROOT, name), "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
			if (!m) continue;
			const key = m[1];
			const value = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
			// Public by design, or too short or too plain to be a secret.
			if (key.startsWith("PUBLIC_") || key.startsWith("VITE_") || PUBLIC_ENV_NAMES.has(key)) continue;
			if (value.length < 16 || /^https?:\/\/[^@]*$/.test(value)) continue;
			if (!/[0-9]/.test(value) || !/[A-Za-z]/.test(value)) continue;
			out.push([key, value]);
		}
	}
	return out;
}

/**
 * Ids, not secrets: they appear in public addresses. A HighLevel location is in every filesafe URL;
 * the Hugging Face OAuth client id is in every sign-in link (PKCE, no secret) and is committed on
 * purpose in sites/action-editor/site.ts.
 */
const PUBLIC_ENV_NAMES = new Set(["GHL_SHARED_LOCATION_ID", "HF_OAUTH_CLIENT_ID"]);

const TEXT_FILE = /\.(?:[cm]?[jt]sx?|json|md|mdx|txt|html?|css|ya?ml|toml|svg|patch|sh|sql|csv|xml|map)$|^(?:LICENSE|AGENTS\.md)$/i;
const findings = [];
{
	const secrets = localSecrets();
	for (const rel of written.keys()) {
		if (!TEXT_FILE.test(rel) && !TEXT_FILE.test(rel.split("/").pop())) continue;
		let text;
		try {
			if (statSync(join(TARGET, rel)).size > 30 * 1024 * 1024) continue;
			text = readFileSync(join(TARGET, rel), "utf8");
		} catch {
			continue;
		}
		for (const [label, pattern] of SECRET_PATTERNS) {
			const m = pattern.exec(text);
			if (!m) continue;
			const line = text.slice(0, m.index).split("\n").length;
			findings.push(`${rel}:${line}  looks like a ${label}`);
		}
		for (const [key, value] of secrets) {
			const at = text.indexOf(value);
			if (at < 0) continue;
			findings.push(`${rel}:${text.slice(0, at).split("\n").length}  holds the value of ${key} from this checkout's env file`);
		}
	}
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
const byTop = new Map();
let total = 0;
for (const [rel, size] of written) {
	const top = rel.includes("/") ? rel.split("/")[0] : "(root files)";
	const entry = byTop.get(top) ?? [0, 0];
	entry[0]++;
	entry[1] += size;
	byTop.set(top, entry);
	total += size;
}
console.log(`AI Studio export → ${TARGET}`);
console.log(`  ${written.size} files, ${mb(total)}; ${changed} written, ${removed} removed`);
for (const [top, [count, size]] of [...byTop].sort((a, b) => b[1][1] - a[1][1])) {
	console.log(`    ${top.padEnd(18)} ${String(count).padStart(6)} files  ${mb(size).padStart(9)}`);
}
console.log(`  public/: ${publicReport.mode}`);
console.log(
	`    shipped ${publicReport.shipped} files (${mb(publicReport.shippedBytes)}); left out ${publicReport.remote} (${mb(publicReport.remoteBytes)})`,
);
if (publicReport.unlisted.length) {
	const bytes = publicReport.unlisted.reduce((sum, [, size]) => sum + size, 0);
	console.log(`    NOT in either list, left out: ${publicReport.unlisted.length} files (${mb(bytes)}), e.g.`);
	for (const [rel] of publicReport.unlisted.slice(0, 8)) console.log(`      ${rel}`);
}
console.log(`  dependencies: ${Object.keys(dependencies).length}, dev: ${Object.keys(devDependencies).length}, overrides: ${Object.keys(overrideMap).length}, patches: ${Object.keys(patched).length}`);
if (droppedOverrides.length) {
	console.log(`  pnpm overrides bun cannot express (left to bun's resolver):`);
	for (const line of droppedOverrides) console.log(`    ${line}`);
}
for (const note of notes) console.log(`  note: ${note}`);
console.log(`  typecheck in the target covers only: ${TYPECHECKED.join(", ")}`);

if (findings.length) {
	console.error(`\nSECRET SCAN FAILED: ${findings.length} finding(s). Nothing here may be pushed.`);
	for (const line of findings.slice(0, 50)) console.error(`  ${line}`);
	if (findings.length > 50) console.error(`  … and ${findings.length - 50} more`);
	process.exit(1);
}
console.log("  secret scan: clean");

// The record the next export compares the target with. Written last: a run that stopped left the old one.
{
	const files = {};
	for (const rel of [...written.keys()].sort()) {
		const file = join(TARGET, rel);
		if (existsSync(file)) files[rel] = shortHash(file);
	}
	writeFileSync(join(TARGET, RECORD), `${JSON.stringify({ note: "Written by Action Editor's export. Do not edit.", files }, null, "\t")}\n`);
}
for (const note of notesEarly) console.log(`  note: ${note}`);
