/**
 * A .docx or .pptx is a zip, and a few KB of zip can inflate to gigabytes.
 * The readers refuse XML parts whose stated size is over the cap before
 * inflating anything, and stop inflating once a part passes it even when
 * its header understates the size.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { MAX_OFFICE_ENTRY_BYTES, parseDocxBytes, parsePptxBytes } from "../lib/doc-parse/office";

const DOC_XML = (body: string) =>
	`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;

async function zipOf(files: Record<string, string>): Promise<Uint8Array> {
	const zip = new JSZip();
	for (const [name, text] of Object.entries(files)) zip.file(name, text);
	return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

/** Rewrites every stated uncompressed size (local headers and central directory) to `size`. */
function understate(bytes: Uint8Array, size: number): Uint8Array {
	const out = bytes.slice();
	const view = new DataView(out.buffer);
	for (let i = 0; i + 4 <= out.length; i++) {
		const sig = view.getUint32(i, true);
		if (sig === 0x04034b50) view.setUint32(i + 22, size, true);
		else if (sig === 0x02014b50) view.setUint32(i + 24, size, true);
	}
	return out;
}

test("a small docx still reads", async () => {
	const bytes = await zipOf({ "word/document.xml": DOC_XML("<w:p><w:r><w:t>Hello</w:t></w:r></w:p>") });
	const blocks = await parseDocxBytes(bytes);
	assert.deepEqual(blocks[0], { type: "paragraph", text: "Hello", bold: false });
});

test("a part that states it inflates past the cap is refused before it is inflated", async () => {
	const big = "a".repeat(MAX_OFFICE_ENTRY_BYTES + 1);
	const bytes = await zipOf({ "word/document.xml": DOC_XML(big) });
	assert.ok(bytes.byteLength < 1024 * 1024, "a few hundred KB of zip");
	await assert.rejects(parseDocxBytes(bytes), /inflates to more than this reader takes/);
	await assert.rejects(parsePptxBytes(await zipOf({ "ppt/presentation.xml": big })), /inflates to more than this reader takes/);
});

test("a part whose header understates its size stops inflating at the cap", async () => {
	const big = "a".repeat(MAX_OFFICE_ENTRY_BYTES + 1024);
	const bytes = understate(await zipOf({ "word/document.xml": DOC_XML(big) }), 100);
	await assert.rejects(parseDocxBytes(bytes), /inflates to more than this reader takes/);
});
