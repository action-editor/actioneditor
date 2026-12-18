import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectOfficeFormat } from "../lib/io/detect-office-format";

describe("detectOfficeFormat", () => {
	it("detects PDF magic", async () => {
		const bytes = new TextEncoder().encode("%PDF-1.4\n%âãÏÓ\n");
		const fmt = await detectOfficeFormat(
			new Blob([bytes], { type: "application/pdf" }),
			"x.pdf",
		);
		assert.equal(fmt, "pdf");
	});

	it("detects CSV by extension/content", async () => {
		const text = "a,b,c\n1,2,3\n4,5,6\n";
		const fmt = await detectOfficeFormat(
			new Blob([text], { type: "text/csv" }),
			"data.csv",
		);
		assert.equal(fmt, "csv");
	});

	it("detects TSV", async () => {
		const text = "a\tb\tc\n1\t2\t3\n";
		const fmt = await detectOfficeFormat(
			new Blob([text], { type: "text/tab-separated-values" }),
			"data.tsv",
		);
		assert.equal(fmt, "tsv");
	});

	it("detects markdown by extension", async () => {
		const fmt = await detectOfficeFormat(
			new Blob(["# Hello\n\nWorld"], { type: "text/markdown" }),
			"notes.md",
		);
		assert.equal(fmt, "md");
	});

	it("detects OLE signature as legacy family via extension", async () => {
		const ole = new Uint8Array(512);
		ole[0] = 0xd0;
		ole[1] = 0xcf;
		ole[2] = 0x11;
		ole[3] = 0xe0;
		ole[4] = 0xa1;
		ole[5] = 0xb1;
		ole[6] = 0x1a;
		ole[7] = 0xe1;
		const fmt = await detectOfficeFormat(new Blob([ole]), "legacy.doc");
		assert.equal(fmt, "doc");
	});
});
