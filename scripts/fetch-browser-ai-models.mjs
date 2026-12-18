#!/usr/bin/env node
/**
 * Fetch and flatten the pinned browser talking-portrait ONNX pack.
 *
 * The runtime expects a **flat** base: it requests `{base}/{filename}` with no
 * `joyvasa/` or `liveportrait-webgpu/` prefix. The Hugging Face repo stores the
 * two trees separately, so this script downloads both at the revision pinned in
 * the manifest and writes them side by side under one directory.
 *
 *   node scripts/fetch-browser-ai-models.mjs                # -> public/models/browser-talking-portrait
 *   node scripts/fetch-browser-ai-models.mjs --out /tmp/tp  # -> upload that dir to a CDN
 *   node scripts/fetch-browser-ai-models.mjs --dry-run      # verify the pack without downloading
 *
 * Set HF_TOKEN if the repo is gated. Re-running skips files already present at
 * the expected size, so an interrupted download resumes cheaply.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const HF_BASE = "https://huggingface.co";
const TRACK_DIR = "public/models/browser-talking-portrait";
const ALLOW_PREFIXES = ["joyvasa/", "liveportrait-webgpu/"];

const args = process.argv.slice(2);
const outArg = args.indexOf("--out");
const outDir = resolve(outArg >= 0 ? args[outArg + 1] : TRACK_DIR);
const force = args.includes("--force");
const dryRun = args.includes("--dry-run");

const authHeaders = () =>
	process.env.HF_TOKEN ? { Authorization: `Bearer ${process.env.HF_TOKEN}` } : {};

function fmtBytes(n) {
	if (n < 1024) return `${n} B`;
	if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
	if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
	return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** Manifest keys may use a `part-*` glob. */
function globToRegExp(pattern) {
	const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*");
	return new RegExp(`^${escaped}$`);
}

async function readManifest() {
	const path = join(resolve(TRACK_DIR), "manifest.json");
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (err) {
		throw new Error(`Cannot read ${path}: ${err.message}`);
	}
}

async function listRepoFiles(repo, revision) {
	const url = `${HF_BASE}/api/models/${repo}/tree/${revision}?recursive=1`;
	const res = await fetch(url, { headers: authHeaders() });
	if (!res.ok) {
		throw new Error(
			`HF tree listing failed (${res.status}). ${
				res.status === 401 || res.status === 403 ? "Set HF_TOKEN for a gated repo." : ""
			}`,
		);
	}
	const tree = await res.json();
	return tree
		.filter((e) => e.type === "file")
		.filter((e) => ALLOW_PREFIXES.some((p) => e.path.startsWith(p)))
		.map((e) => ({ path: e.path, size: e.size ?? 0 }));
}

async function alreadyHave(dest, expectedSize) {
	if (force) return false;
	try {
		const s = await stat(dest);
		return expectedSize > 0 ? s.size === expectedSize : s.size > 0;
	} catch {
		return false;
	}
}

async function download(repo, revision, entry, dest) {
	const url = `${HF_BASE}/${repo}/resolve/${revision}/${encodeURI(entry.path)}`;
	const res = await fetch(url, { headers: authHeaders() });
	if (!res.ok) throw new Error(`GET ${entry.path} -> ${res.status}`);
	await writeFile(dest, Buffer.from(await res.arrayBuffer()));
}

/** SHA-256 over `.part-*` files concatenated in sorted order (how the app loads them). */
async function hashParts(dir, prefix) {
	const names = (await readdir(dir))
		.filter((n) => n.startsWith(prefix))
		.sort((a, b) => a.localeCompare(b));
	if (names.length === 0) return null;
	const hash = createHash("sha256");
	for (const name of names) hash.update(await readFile(join(dir, name)));
	return { hex: hash.digest("hex"), parts: names.length };
}

async function main() {
	const manifest = await readManifest();
	const repo = manifest.hfRepo;
	const revision = manifest.revision;
	if (!repo || !revision || revision.startsWith("unpinned")) {
		throw new Error(`manifest.json has no pinned hfRepo/revision (got ${repo}@${revision})`);
	}

	console.log(`Pack:     ${repo}@${revision.slice(0, 12)}`);
	console.log(`Flatten:  ${ALLOW_PREFIXES.join(" + ")} -> ${outDir}\n`);

	const entries = await listRepoFiles(repo, revision);
	if (entries.length === 0) throw new Error("No matching files in the repo tree");

	// Flattening collapses directories, so a basename collision would silently
	// overwrite one tree with the other.
	const byName = new Map();
	for (const e of entries) {
		const name = basename(e.path);
		if (byName.has(name)) {
			throw new Error(`Flatten collision on "${name}": ${byName.get(name).path} vs ${e.path}`);
		}
		byName.set(name, e);
	}

	const total = entries.reduce((s, e) => s + e.size, 0);
	console.log(`${byName.size} files, ${fmtBytes(total)} total\n`);

	if (dryRun) {
		for (const [name, entry] of byName) {
			console.log(`  ${name.padEnd(52)} ${fmtBytes(entry.size).padStart(10)}  (${entry.path})`);
		}
		console.log("\n--dry-run: nothing downloaded.");
	} else {
		await mkdir(outDir, { recursive: true });
		let downloaded = 0;
		let skipped = 0;
		for (const [name, entry] of byName) {
			const dest = join(outDir, name);
			if (await alreadyHave(dest, entry.size)) {
				skipped++;
				continue;
			}
			process.stdout.write(`  ↓ ${name} (${fmtBytes(entry.size)})… `);
			await download(repo, revision, entry, dest);
			downloaded++;
			process.stdout.write("done\n");
		}
		console.log(`\n${downloaded} downloaded, ${skipped} already present.`);
	}

	// Required-file check straight from the manifest.
	const missing = [];
	for (const [pattern, spec] of Object.entries(manifest.files ?? {})) {
		if (!spec?.required) continue;
		const re = globToRegExp(pattern);
		if (![...byName.keys()].some((n) => re.test(n))) missing.push(pattern);
	}
	if (missing.length > 0) {
		console.error(`\nMissing required artifacts: ${missing.join(", ")}`);
		process.exitCode = 1;
		return;
	}
	console.log("All required artifacts present.");

	// The SPADE generator must be the WebGPU-rewritten graph, not the Linux .so
	// export — the wrong one loads and then fails at render time.
	const expected = [
		...(Array.isArray(manifest.webgpuSpadeGeneratorSha256Prefixes) ? manifest.webgpuSpadeGeneratorSha256Prefixes : []),
		...(manifest.webgpuSpadeGeneratorSha256Prefix ? [manifest.webgpuSpadeGeneratorSha256Prefix] : []),
	];
	if (expected.length > 0 && !dryRun) {
		for (const kind of ["preview", "quality"]) {
			const got = await hashParts(outDir, `liveportrait-generator-${kind}-fp16.onnx.part-`);
			if (!got) {
				console.log(`  SPADE ${kind}: not present (optional)`);
				continue;
			}
			const ok = expected.some((p) => got.hex.startsWith(p.slice(0, 16)));
			console.log(
				`  SPADE ${kind}: ${got.hex.slice(0, 16)}… (${got.parts} parts) ${
					ok ? "matches manifest" : `DOES NOT match expected ${expected.map((p) => p.slice(0, 16)).join("… or ")}…`
				}`,
			);
		}
	}

	const isDefaultOut = outDir === resolve(TRACK_DIR);
	console.log(
		isDefaultOut
			? "\nServed same-origin from /models/browser-talking-portrait — no env var needed.\n" +
					"For production, upload this directory to a CDN and set\n" +
					"PUBLIC_TALKING_PORTRAIT_MODEL_BASE to its root (a deploy cannot carry\n" +
					"multi-GB files inside public/)."
			: `\nUpload ${outDir} to a CDN and set PUBLIC_TALKING_PORTRAIT_MODEL_BASE to its root.`,
	);
}

main().catch((err) => {
	console.error(`\n${err.message}`);
	process.exit(1);
});
