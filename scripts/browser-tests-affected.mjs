#!/usr/bin/env node
/**
 * Says whether a set of changed files can affect the CPU browser tests, so CI
 * can skip installing Playwright (the slowest part of the run) on commits that
 * only touch backend code.
 *
 * A path list would guess wrong: the editor tree imports through "@/" into
 * lib/, app/ and components/, which are mostly server code. So this bundles
 * every test/browser/*-entry.ts the way the specs do and checks the changed
 * files against what the bundles actually read.
 *
 *   node scripts/browser-tests-affected.mjs <file with one changed path per line>
 *
 * Prints `affected=true|false` (append it to $GITHUB_OUTPUT). Any failure to
 * work it out prints `affected=true`, so the tests run rather than skip.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { browserBundleAlias } from "./browser-bundle-alias.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BROWSER_DIR = join(ROOT, "test", "browser");

// Changes here reach the tests without being bundled: the specs and harness
// themselves, the Playwright setup, dependencies, and the public/ assets the
// harness serves (MediaPipe WASM, .tflite).
const ALWAYS = [
	/^test\/browser\//,
	/^playwright\.config\.ts$/,
	// Which module answers an import name in every bundle.
	/^scripts\/browser-bundle-alias\.mjs$/,
	/^public\//,
	/(^|\/)package\.json$/,
	/^pnpm-lock\.yaml$/,
	/^patches\//,
	/^\.github\/workflows\/ci\.yml$/,
	/^scripts\/browser-tests-affected\.mjs$/,
	// gpu-panel-text.spec.ts reads the GPU studio page itself, not through a bundle
	/^workers\/gpu-panel\//,
	/^scripts\/gpu-panel-/,
];

function report(affected, why) {
	console.error(`[browser-tests-affected] ${why}`);
	console.log(`affected=${affected}`);
}

async function main() {
	const listFile = process.argv[2];
	if (!listFile) return report(true, "no changed-file list given");
	const changed = readFileSync(listFile, "utf8")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (changed.length === 0) return report(true, "changed-file list is empty");

	const always = changed.find((f) => ALWAYS.some((re) => re.test(f)));
	if (always) return report(true, `${always} always runs the tests`);

	const entries = readdirSync(BROWSER_DIR)
		.filter((n) => n.endsWith("-entry.ts"))
		.map((n) => join(BROWSER_DIR, n));
	const result = await build({
		entryPoints: entries,
		bundle: true,
		write: false,
		metafile: true,
		outdir: join(ROOT, ".browser-tests-affected"),
		format: "iife",
		platform: "browser",
		target: "chrome110",
		alias: browserBundleAlias(ROOT),
		loader: { ".css": "text" },
		logLevel: "silent",
	});
	const inputs = new Set(
		Object.keys(result.metafile.inputs).map((p) =>
			relative(ROOT, join(process.cwd(), p)),
		),
	);
	const hit = changed.find((f) => inputs.has(f));
	if (hit) return report(true, `${hit} is in a browser test bundle`);
	report(
		false,
		`none of ${changed.length} changed files is bundled by a browser test`,
	);
}

main().catch((err) => report(true, `could not decide: ${err?.message ?? err}`));
