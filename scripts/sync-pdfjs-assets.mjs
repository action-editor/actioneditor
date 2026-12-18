#!/usr/bin/env node
/**
 * Copy pdf.js runtime asset directories into public/pdfjs-dist so the browser
 * can fetch CMaps, standard fonts, and WASM codecs from a same-origin URL.
 *
 * A bundler cannot emit `new URL("pdfjs-dist/cmaps/", import.meta.url)`:
 * those are directories, not modules.
 */
import { cp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "node_modules", "pdfjs-dist");
const DEST = join(ROOT, "public", "pdfjs-dist");
const DIRS = ["cmaps", "standard_fonts", "wasm"];

if (!existsSync(SRC)) {
	console.warn("[sync-pdfjs-assets] pdfjs-dist not installed — skipping");
	process.exit(0);
}

await rm(DEST, { recursive: true, force: true });
for (const dir of DIRS) {
	const from = join(SRC, dir);
	if (!existsSync(from)) {
		console.warn(`[sync-pdfjs-assets] missing ${dir} in pdfjs-dist`);
		continue;
	}
	await cp(from, join(DEST, dir), { recursive: true });
}
console.log("[sync-pdfjs-assets] Wrote cmaps, standard_fonts, wasm to public/pdfjs-dist/");

// The frame-decode worker (packages/actioneditor-core/src/video/decode-worker.ts)
// runs from a Blob URL and cannot import a package by name, so the installed
// mediabunny build is served from the app's own address.
const MEDIABUNNY = join(ROOT, "node_modules", "mediabunny", "dist", "bundles", "mediabunny.min.mjs");
const MEDIABUNNY_DEST = join(ROOT, "public", "lib", "mediabunny");
if (existsSync(MEDIABUNNY)) {
	await rm(MEDIABUNNY_DEST, { recursive: true, force: true });
	await cp(MEDIABUNNY, join(MEDIABUNNY_DEST, "mediabunny.min.mjs"));
	console.log("[sync-pdfjs-assets] Wrote public/lib/mediabunny/mediabunny.min.mjs");
} else {
	console.warn("[sync-pdfjs-assets] mediabunny bundle not found, the decode worker will fall back to the public build");
}
