/**
 * lib/doc-parse/legacy.ts reads Word 97–2003 (.doc), PowerPoint 97–2003
 * (.ppt) and RTF as text, in plain Node the way the pipeline planner does.
 * The .doc and .ppt fixtures are built here with cfb: the smallest files
 * that carry the structures the readers look at.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as CFB from "cfb";
import { officeKindOf } from "../lib/doc-parse/kinds";
import { docBytesToText, pptBytesToText, rtfToText } from "../lib/doc-parse/legacy";
import { officeFileToText } from "../lib/doc-parse/to-text";
import { isDocumentSource, isOfficeSource, isTextSource } from "../lib/pipeline/agent/classify-source";

function compound(streams: Record<string, Uint8Array>): Uint8Array {
	const cfb = CFB.utils.cfb_new();
	for (const [name, content] of Object.entries(streams)) {
		CFB.utils.cfb_add(cfb, `/${name}`, content);
	}
	return new Uint8Array(CFB.write(cfb, { type: "array" }) as number[]);
}

/**
 * A .doc whose text is two pieces: "Hello " stored as single bytes, then
 * "wörld ✓\r" plus a field and a table row stored as UTF-16.
 */
function docBytes(opts: { encrypted?: boolean; nFib?: number } = {}): Uint8Array {
	const pieceA = "Hello ";
	const pieceB = "wörld ✓\r\u0013 HYPERLINK \"x\" \u0014link\u0015 text\rA\u0007B\u0007\u0007end\r";
	const word = new Uint8Array(0x1000);
	const w = new DataView(word.buffer);
	w.setUint16(0, 0xa5ec, true);
	w.setUint16(2, opts.nFib ?? 0xc1, true);
	w.setUint16(0x0a, 0x0200 | (opts.encrypted ? 0x0100 : 0), true);
	w.setInt32(0x4c, pieceA.length + pieceB.length, true);
	const fcA = 0x800;
	for (let i = 0; i < pieceA.length; i++) word[fcA + i] = pieceA.charCodeAt(i);
	const fcB = 0x900;
	for (let i = 0; i < pieceB.length; i++) w.setUint16(fcB + i * 2, pieceB.charCodeAt(i), true);

	const n = 2;
	const lcb = (n + 1) * 4 + n * 8;
	const table = new Uint8Array(5 + lcb);
	const t = new DataView(table.buffer);
	table[0] = 0x02;
	t.setUint32(1, lcb, true);
	const cps = [0, pieceA.length, pieceA.length + pieceB.length];
	cps.forEach((cp, i) => t.setUint32(5 + i * 4, cp, true));
	const pcd = 5 + (n + 1) * 4;
	t.setUint32(pcd + 2, (fcA * 2) | 0x40000000, true);
	t.setUint32(pcd + 8 + 2, fcB, true);
	w.setUint32(0x1a2, 0, true);
	w.setUint32(0x1a6, table.length, true);
	return compound({ WordDocument: word, "1Table": table });
}

function record(verInst: number, type: number, body: Uint8Array): Uint8Array {
	const out = new Uint8Array(8 + body.length);
	const v = new DataView(out.buffer);
	v.setUint16(0, verInst, true);
	v.setUint16(2, type, true);
	v.setUint32(4, body.length, true);
	out.set(body, 8);
	return out;
}
const concat = (...parts: Uint8Array[]) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};
const container = (type: number, ...children: Uint8Array[]) => record(0x000f, type, concat(...children));
const chars = (s: string) => {
	const b = new Uint8Array(s.length * 2);
	const v = new DataView(b.buffer);
	for (let i = 0; i < s.length; i++) v.setUint16(i * 2, s.charCodeAt(i), true);
	return record(0, 0x0fa0, b);
};
const bytesAtom = (s: string) => record(0, 0x0fa8, Uint8Array.from(s, (c) => c.charCodeAt(0)));
const persist = () => record(0, 0x03f3, new Uint8Array(20));

function pptBytes(encrypted = false): Uint8Array {
	const doc = container(
		0x03e8,
		container(0x03f8, chars("Click to edit Master title style")),
		container(0x0ff0, persist(), chars("Spring launch\rThree new colors"), persist(), bytesAtom("Prices from $9")),
		container(0x03ee, container(0xf00d, chars("Spring launch")), container(0xf00d, chars("Free shipping"))),
		container(0x03f0, chars("Speaker notes stay out")),
	);
	const streams: Record<string, Uint8Array> = { "PowerPoint Document": doc };
	if (encrypted) streams.EncryptedSummary = new Uint8Array(16);
	return compound(streams);
}

test("officeKindOf knows the old formats", () => {
	assert.equal(officeKindOf("brief.DOC"), "doc");
	assert.equal(officeKindOf("deck.ppt"), "ppt");
	assert.equal(officeKindOf("show.pps"), "ppt");
	assert.equal(officeKindOf("letter.rtf"), "rtf");
	assert.equal(officeKindOf("file", "application/msword"), "doc");
	assert.equal(officeKindOf("file", "text/rtf"), "rtf");
	const file = (name: string) => ({ fileId: name, name });
	for (const name of ["a.doc", "a.ppt", "a.rtf"]) {
		assert.ok(isOfficeSource(file(name)), name);
		assert.ok(isDocumentSource(file(name)), name);
		assert.ok(!isTextSource(file(name)), name);
	}
});

test(".doc: both piece kinds, a field's shown text, a table row", async () => {
	const text = await docBytesToText(docBytes());
	assert.equal(text, "Hello wörld ✓\nlink text\nA | B\nend");
	assert.equal(await officeFileToText(docBytes(), "doc"), text);
});

test(".doc: a web page or RTF saved under a .doc name", async () => {
	const html = "<html><head><style>p{}</style></head><body><h1>Offer</h1><p>Save&nbsp;20&amp;more</p><table><tr><td>A</td><td>B</td></tr></table></body></html>";
	assert.equal(await docBytesToText(new TextEncoder().encode(html)), "Offer\nSave 20&more\nA | B");
	assert.equal(await docBytesToText(new TextEncoder().encode("{\\rtf1 Hi\\par there}")), "Hi\nthere");
});

test(".doc: a password or Word 95 is refused with what to do", async () => {
	await assert.rejects(docBytesToText(docBytes({ encrypted: true })), /password/);
	await assert.rejects(docBytesToText(docBytes({ nFib: 0x65 })), /Word 95/);
	await assert.rejects(docBytesToText(new Uint8Array([1, 2, 3])), /not a readable/);
});

test(".ppt: slides in order, drawn text once, masters and notes left out", async () => {
	const text = await pptBytesToText(pptBytes());
	assert.equal(
		text,
		"## Slide 1\nSpring launch\nThree new colors\n\n## Slide 2\nPrices from $9\n\n## Other text on slides\nFree shipping",
	);
	await assert.rejects(pptBytesToText(pptBytes(true)), /password/);
});

test(".rtf: body text, escapes, Unicode, tables; header groups skipped", async () => {
	const rtf =
		"{\\rtf1\\ansi\\uc1{\\fonttbl{\\f0 Arial;}}{\\colortbl;\\red0\\green0\\blue0;}" +
		"{\\*\\generator Writer;}{\\info{\\title Hidden}}" +
		"\\pard Caf\\'e9 \\{curly\\} \\u8364? price\\par" +
		"\\trowd\\intbl Name\\cell City\\cell\\row " +
		"Line\\line two\\tab end}";
	const text = rtfToText(rtf);
	assert.equal(text, "Café {curly} € price\nName | City\nLine\ntwo end");
	assert.equal(await officeFileToText(new TextEncoder().encode(rtf), "rtf"), text);
	assert.throws(() => rtfToText("plain text"), /not an RTF/);
});
