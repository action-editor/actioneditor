import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pdfjsDocumentParams } from "../lib/pdf/pdfjs-browser";

test("pdf.js CMaps and fonts are public URLs, not import.meta directory resolves", () => {
	const params = pdfjsDocumentParams();
	assert.equal(params.cMapUrl, "/pdfjs-dist/cmaps/");
	assert.equal(params.standardFontDataUrl, "/pdfjs-dist/standard_fonts/");
	assert.equal(params.wasmUrl, "/pdfjs-dist/wasm/");
	assert.equal(params.cMapPacked, true);

	const src = readFileSync(
		join(process.cwd(), "app/(workspace)/document/lib/pdf/pdfjs-browser.ts"),
		"utf8",
	);
	const urlArgs = [...src.matchAll(/new URL\(\s*["']([^"']+)["']/g)].map(
		(m) => m[1],
	);
	assert.deepEqual(
		urlArgs,
		["pdfjs-dist/build/pdf.worker.min.mjs"],
		"only the worker file may use import.meta URL resolve — a bundler cannot emit a directory",
	);
});
