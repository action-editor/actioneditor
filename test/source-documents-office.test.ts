/**
 * The MCP document tools take PDF, spreadsheets, Word, PowerPoint and RTF
 * beside markdown and text: they list them with a format, read them as text,
 * refuse to rewrite them in place, and source_add_from_url { mediaType:
 * "document" } copies one into My Files (lib/mcp/document-from-url.ts).
 * Merge Data's From Sources lists only the sources that hold a table.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
	describeDocumentRef,
	documentFormatOf,
	type DocumentUploadFn,
	fetchDocumentText,
	isDocumentFilename,
	isEditableDocumentFilename,
} from "../lib/mcp/create-document";
import { addDocumentFromUrl, addStoredDocument, documentFilename, DocumentUrlError } from "../lib/mcp/document-from-url";
import { googleDocsExportUrl, sourceTools } from "../lib/mcp/tools/sources";
import { SOURCE_FILE_ACCEPT } from "../lib/doc-parse/kinds";
import { tableKindOf } from "../lib/bulk-generate/read-table";
import { pulledSourceFrom } from "../lib/mcp/source-pull-local";
import { pullDocumentToThisComputer, pullFileToThisComputer } from "../packages/actioneditor-editor/services/pull-url-file";
import { withStandInNet } from "./helpers/public-net";

async function xlsxBytes(): Promise<ArrayBuffer> {
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet("Promos");
	ws.addRow(["HEADLINE", "PRICE"]);
	ws.addRow(["Spring sale", 9]);
	ws.getCell("B2").numFmt = '"$"#,##0.00';
	const buf = await wb.xlsx.writeBuffer();
	return buf instanceof ArrayBuffer ? buf : new Uint8Array(buf as ArrayLike<number>).buffer;
}

async function pdfBytes(text: string): Promise<ArrayBuffer> {
	const doc = await PDFDocument.create();
	const page = doc.addPage();
	page.drawText(text, { x: 50, y: 700, font: await doc.embedFont(StandardFonts.Helvetica), size: 14 });
	const bytes = await doc.save();
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** The read addDocumentFromUrl is given, answering from `routes`: no network. */
function fakeRead(routes: Record<string, { body: ArrayBuffer | string; type?: string }>): (url: string) => Promise<{ bytes: ArrayBuffer; contentType: string | null }> {
	return async (url) => {
		const hit = routes[url];
		if (!hit) throw Object.assign(new Error("the address answered 404"), { reason: "status", status: 404 });
		const bytes = typeof hit.body === "string" ? (new TextEncoder().encode(hit.body).buffer as ArrayBuffer) : hit.body;
		return { bytes, contentType: hit.type ?? null };
	};
}

function uploadSpy(calls: Array<Parameters<DocumentUploadFn>[0]>): DocumentUploadFn {
	return async (p) => {
		calls.push(p);
		return { url: `https://assets.cdn.filesafe.space/loc/media/${p.filename}`, ghl: { mediaId: `m_${p.filename}` } };
	};
}

test("documentFormatOf: text is editable; PDF and Office files are read-only documents", () => {
	assert.equal(documentFormatOf("brief.md"), "text");
	assert.equal(documentFormatOf("notes", "text/plain"), "text");
	assert.equal(documentFormatOf("deck.pdf"), "pdf");
	assert.equal(documentFormatOf("file", "application/pdf"), "pdf");
	assert.equal(documentFormatOf("Leads.xlsx"), "xlsx");
	assert.equal(documentFormatOf("export.csv"), "csv");
	assert.equal(documentFormatOf("old.doc"), "doc");
	assert.equal(documentFormatOf("deck.ppt"), "ppt");
	assert.equal(documentFormatOf("letter.rtf"), "rtf");
	assert.equal(documentFormatOf("clip.mp4", "video/mp4"), null);
	assert.ok(isDocumentFilename("Leads.xlsx"));
	assert.ok(!isEditableDocumentFilename("Leads.xlsx"));
	assert.ok(isEditableDocumentFilename("brief.txt"));
	const ref = { fileId: "1", url: "u", name: "Leads.xlsx", provider: "SharedStorage", sourceId: "s" };
	assert.deepEqual(
		{ format: describeDocumentRef(ref).format, editable: describeDocumentRef(ref).editable },
		{ format: "xlsx", editable: false },
	);
});

test("fetchDocumentText reads a spreadsheet and a PDF as text", async () => {
	const xlsxUrl = "https://assets.cdn.filesafe.space/loc/media/promos.xlsx";
	const pdfUrl = "https://assets.cdn.filesafe.space/loc/media/brief.pdf";
	const xlsx = await xlsxBytes();
	const pdf = await pdfBytes("Spring launch brief");
	// HighLevel's CDN is a public address like any other: the read goes through
	// the public-only request, here to a stand-in server (test/helpers/public-net.ts).
	await withStandInNet(
		(req, res) => {
			const pdfAsked = req.url === "/loc/media/brief.pdf";
			res.writeHead(200, pdfAsked ? { "content-type": "application/pdf" } : {});
			res.end(Buffer.from(pdfAsked ? pdf : xlsx));
		},
		{ "assets.cdn.filesafe.space": ["151.101.1.9"] },
		async (s) => {
			assert.equal(await fetchDocumentText(xlsxUrl, { name: "promos.xlsx" }, s.net), "HEADLINE | PRICE\nSpring sale | $9.00");
			assert.match(await fetchDocumentText(pdfUrl, { name: "brief.pdf" }, s.net), /Spring launch brief/);
			await assert.rejects(fetchDocumentText("https://example.com/x.pdf", { name: "x.pdf" }, s.net), /not a My Files document/);
			assert.equal(s.asked.length, 2, "an address that is not a document's is never asked");
		},
	);
});

test("addDocumentFromUrl copies a spreadsheet into My Files and selects it on the pipeline", async () => {
	const calls: Array<Parameters<DocumentUploadFn>[0]> = [];
	const kits: Array<{ id: string; files: Record<string, unknown> }> = [];
	const dropped: string[] = [];
	const staged = "https://x.supabase.co/storage/v1/object/public/post-media/u/p/posts/documents/abc.xlsx";
	const result = await addDocumentFromUrl(
		{ userId: "u1", fetchUrl: staged, name: "Promos", pipelineId: "pipe1", staged: true },
		{
			read: fakeRead({ [staged]: { body: await xlsxBytes() } }),
			upload: uploadSpy(calls),
			addToPipelineKit: async (id, files) => {
				kits.push({ id, files });
			},
			dropStaged: async (url) => {
				dropped.push(url);
			},
		},
	);
	assert.equal(calls[0]?.filename, "Promos.xlsx");
	assert.equal(calls[0]?.contentType, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
	assert.equal(result.format, "xlsx");
	assert.equal(result.editable, false);
	assert.equal(result.provider, "SharedStorage");
	assert.ok(result.charCount > 0);
	assert.equal(kits[0]?.id, "pipe1");
	assert.equal(result.selectedKey, Object.keys(kits[0]!.files)[0]);
	assert.deepEqual(dropped, [staged]);
});

test("addDocumentFromUrl refuses a page, a media file and an unreadable workbook", async () => {
	const deps = (route: { body: ArrayBuffer | string; type?: string }) => ({
		read: fakeRead({ "https://e.com/f": route }),
		upload: uploadSpy([]),
	});
	await assert.rejects(
		addDocumentFromUrl({ userId: "u", fetchUrl: "https://e.com/f", name: "f" }, deps({ body: "<html>", type: "text/html" })),
		(e: unknown) => e instanceof DocumentUrlError && /not a document/.test(e.message),
	);
	await assert.rejects(
		addDocumentFromUrl({ userId: "u", fetchUrl: "https://e.com/f", name: "clip.mp4" }, deps({ body: "x", type: "video/mp4" })),
		DocumentUrlError,
	);
	await assert.rejects(
		addDocumentFromUrl({ userId: "u", fetchUrl: "https://e.com/f", name: "bad.xlsx" }, deps({ body: "not a zip" })),
		/could not be read/,
	);
});

test("documentFilename keeps a readable extension and adds one otherwise", () => {
	assert.equal(documentFilename("Q4 report.pdf", "pdf"), "Q4 report.pdf");
	assert.equal(documentFilename("Q4 report", "pdf"), "Q4 report.pdf");
	assert.equal(documentFilename("a/b.csv", "csv"), "a-b.csv");
});

test("Google Docs, Sheets and Slides links become their export downloads", () => {
	assert.deepEqual(googleDocsExportUrl("https://docs.google.com/spreadsheets/d/AbC_1-x/edit#gid=0"), {
		url: "https://docs.google.com/spreadsheets/d/AbC_1-x/export?format=xlsx",
		ext: "xlsx",
	});
	assert.equal(googleDocsExportUrl("https://docs.google.com/document/d/D1/edit")?.ext, "docx");
	assert.equal(googleDocsExportUrl("https://docs.google.com/presentation/d/P1/edit")?.ext, "pptx");
	assert.equal(googleDocsExportUrl("https://example.com/document/d/x"), null);
});

test("the tools say documents are taken, and update refuses a read-only one", async () => {
	const add = sourceTools.find((t) => t.name === "source_add_from_url");
	const props = add?.inputSchema.properties as Record<string, { enum?: string[] }>;
	assert.ok(props.mediaType?.enum?.includes("document"));
	assert.ok("pipelineId" in props);
	assert.match(String(sourceTools.find((t) => t.name === "source_list_documents")?.description), /PDF/);
	assert.match(String(sourceTools.find((t) => t.name === "source_upload_url")?.description), /document/);
});

test("Sources upload pickers take documents; Merge Data's From Sources lists tables only", () => {
	for (const ext of [".pdf", ".xlsx", ".xls", ".ods", ".csv", ".docx", ".doc", ".pptx", ".ppt", ".rtf", ".md"]) {
		assert.ok(SOURCE_FILE_ACCEPT.split(",").includes(ext), ext);
	}
	assert.ok(SOURCE_FILE_ACCEPT.startsWith("image/*,video/*,audio/*,"));
	assert.equal(tableKindOf("Leads.xlsx"), "xlsx");
	assert.equal(tableKindOf("brief.pdf"), null);
});

/** A tab: the site's answer to a plain fetch, and the desktop app's calls when it is one. */
async function asTab<T>(answer: () => Response | Promise<Response>, web: Record<string, unknown> | null, run: (asked: string[]) => Promise<T>): Promise<T> {
	const g = globalThis as Record<string, unknown>;
	const had = { fetch: g.fetch, window: g.window };
	const asked: string[] = [];
	g.fetch = async (url: string) => {
		asked.push(String(url));
		return answer();
	};
	g.window = web ? { actionEditorDesktop: { web } } : {};
	try {
		return await run(asked);
	} finally {
		g.fetch = had.fetch;
		if (had.window === undefined) delete g.window;
		else g.window = had.window;
	}
}

const DOC_URL = "https://files.example.com/q4";

test("a document at another site is downloaded and read by the person's own computer, and our server only records it", async () => {
	const bytes = await xlsxBytes();
	const got = await asTab(() => new Response(bytes, { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } }), null, () =>
		pullDocumentToThisComputer(DOC_URL, { name: "Promos" }),
	);
	assert.deepEqual([got.via, got.file.name, got.document.format], ["direct", "Promos.xlsx", "xlsx"]);
	assert.ok(got.document.charCount > 0);

	const pulled = pulledSourceFrom({ url: "https://storage.example/Promos.xlsx", fileId: "m7", via: "direct", document: got.document });
	assert.deepEqual(pulled?.document, got.document);
	const kits: string[] = [];
	const added = await addStoredDocument({ fileId: "m7", url: pulled!.url, checked: pulled!.document!, pipelineId: "pipe1" }, { addToPipelineKit: async (id) => void kits.push(id) });
	assert.deepEqual([added.fileId, added.name, added.provider, added.hosted, kits], ["m7", "Promos.xlsx", "SharedStorage", true, ["pipe1"]]);
	assert.equal(pulledSourceFrom({ url: "https://storage.example/a", document: { format: "constructor", filename: "a" } })?.document, undefined, "a format that is not one is dropped");
});

test("the desktop app reads a document the site keeps from browsers, and an older app is told to update", async () => {
	const pdf = await pdfBytes("Quarterly numbers");
	const blocked = () => Promise.reject(new TypeError("Failed to fetch"));
	const caps: unknown[] = [];
	const app = { fetchFile: async (_url: string, opts: unknown) => (caps.push(opts), { ok: true, base64: Buffer.from(pdf).toString("base64"), contentType: "application/pdf" }) };
	const got = await asTab(blocked, app, async (asked) => {
		const r = await pullDocumentToThisComputer(DOC_URL, { name: "Report" });
		assert.deepEqual(asked, [], "the page itself did not ask");
		return r;
	});
	assert.deepEqual([got.via, got.file.name, got.file.size], ["desktop", "Report.pdf", pdf.byteLength]);
	assert.deepEqual(caps, [{ maxBytes: 25 * 1024 * 1024 }]);
	await assert.rejects(asTab(blocked, { saveMedia: async () => ({ ok: false, error: "x" }) }, () => pullDocumentToThisComputer(DOC_URL, { name: "Report" })), /cannot download documents: update it; This site does not let a browser tab read it/);
	await assert.rejects(asTab(blocked, null, () => pullDocumentToThisComputer(DOC_URL, { name: "Report" })), /^Error: This site does not let a browser tab read it$/);
});

test("a web page in place of the file is refused on the person's computer, before anything is stored", async () => {
	const page = () => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html; charset=utf-8" } });
	await assert.rejects(asTab(page, null, () => pullDocumentToThisComputer(DOC_URL, { name: "notes.txt" })), /answered with a web page/);
	await assert.rejects(asTab(page, null, () => pullDocumentToThisComputer(DOC_URL, { name: "report.pdf" })), /answered with a web page/);
	await assert.rejects(asTab(page, null, () => pullFileToThisComputer("https://files.example.com/a.mp4", { name: "a", mediaType: "video", expected: "video" })), /web page, not a media file/);
	const picture = () => new Response("x", { headers: { "content-type": "image/png" } });
	await assert.rejects(asTab(picture, null, () => pullFileToThisComputer("https://files.example.com/a", { name: "a", mediaType: "video", expected: "video" })));
	const big = () => new Response("x", { headers: { "content-type": "application/pdf", "content-length": String(26 * 1024 * 1024) } });
	await assert.rejects(asTab(big, null, () => pullDocumentToThisComputer(DOC_URL, { name: "a.pdf" })), /over 25 MB/);
});
