#!/usr/bin/env node
/**
 * Checks scripts/tanstack/asset-split.json against what is under public/:
 * every file must match exactly one of `ship` and `remote`. Prints what each
 * side weighs. Exits 1 on a file that matches neither or both.
 *
 *   node scripts/tanstack/asset-split-check.mjs            the check and the totals
 *   node scripts/tanstack/asset-split-check.mjs --list     also every shipped file
 *   node scripts/tanstack/asset-split-check.mjs --write-manifest
 *        also write scripts/tanstack/remote-assets.json (writeRemoteManifest)
 *
 * `splitOf` and `globToRegExp` are exported for a script that copies the
 * shipped files.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PUBLIC = join(ROOT, "public");

/** `*` stays inside one path segment; `**` crosses any number of them. */
export function globToRegExp(glob) {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			out += ".*";
			i++;
			if (glob[i + 1] === "/") i++;
		} else if (c === "*") {
			out += "[^/]*";
		} else {
			out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${out}$`);
}

/** "ship", "remote", "both" or "neither" for a path relative to public/. */
export function splitOf(path, split) {
	const ship = split.ship.some((g) => globToRegExp(g).test(path));
	const remote = split.remote.some((g) => globToRegExp(g).test(path));
	if (ship && remote) return "both";
	return ship ? "ship" : remote ? "remote" : "neither";
}

export function readSplit() {
	return JSON.parse(readFileSync(join(ROOT, "scripts/tanstack/asset-split.json"), "utf8"));
}

function walk(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (entry.isFile()) out.push(full);
	}
	return out;
}

export const REMOTE_MANIFEST = join(ROOT, "scripts/tanstack/remote-assets.json");

/**
 * Writes scripts/tanstack/remote-assets.json: every `remote` file with its
 * size and SHA-256. A deployment's setup step (src/routes/api/setup/assets.ts)
 * copies these files into the site's own storage and checks each against its
 * hash, so whatever source it copies from cannot hand it a different file.
 * Returns true when the file changed.
 */
export function writeRemoteManifest() {
	const split = readSplit();
	const files = [];
	for (const full of walk(PUBLIC)) {
		const path = relative(PUBLIC, full).split(sep).join("/");
		if (path.endsWith(".DS_Store") || splitOf(path, split) !== "remote") continue;
		const bytes = readFileSync(full);
		files.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
	}
	files.sort((a, b) => (a.path < b.path ? -1 : 1));
	const text = `${JSON.stringify({ $comment: "Written by scripts/tanstack/asset-split-check.mjs --write-manifest. Do not edit.", files }, null, "\t")}\n`;
	let before = "";
	try {
		before = readFileSync(REMOTE_MANIFEST, "utf8");
	} catch {}
	if (before === text) return false;
	writeFileSync(REMOTE_MANIFEST, text);
	return true;
}

function main() {
	if (process.argv.includes("--write-manifest")) {
		console.log(writeRemoteManifest() ? "remote-assets.json written" : "remote-assets.json up to date");
	}
	const split = readSplit();
	const totals = { ship: { bytes: 0, files: [] }, remote: { bytes: 0, files: [] } };
	const wrong = [];
	for (const full of walk(PUBLIC)) {
		const path = relative(PUBLIC, full).split(sep).join("/");
		// Finder leaves these; they are not served files.
		if (path.endsWith(".DS_Store")) continue;
		const side = splitOf(path, split);
		if (side === "both" || side === "neither") {
			wrong.push(`${side}: ${path}`);
			continue;
		}
		const size = statSync(full).size;
		totals[side].bytes += size;
		totals[side].files.push([size, path]);
	}
	const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;
	for (const side of ["ship", "remote"]) {
		console.log(`${side.padEnd(6)} ${mb(totals[side].bytes).padStart(10)}  ${totals[side].files.length} files`);
	}
	if (process.argv.includes("--list")) {
		for (const [size, path] of totals.ship.files.sort((a, b) => b[0] - a[0])) {
			console.log(`  ${String(Math.round(size / 1024)).padStart(6)} KB  ${path}`);
		}
	}
	// A glob that matches nothing is a folder that moved or a typo.
	for (const side of ["ship", "remote"]) {
		for (const glob of split[side]) {
			const re = globToRegExp(glob);
			if (!totals[side].files.some(([, path]) => re.test(path))) console.warn(`matches nothing: ${side} ${glob}`);
		}
	}
	if (wrong.length) {
		console.error(`\n${wrong.length} file(s) under public/ are not in exactly one list of scripts/tanstack/asset-split.json:`);
		for (const line of wrong) console.error(`  ${line}`);
		process.exit(1);
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
