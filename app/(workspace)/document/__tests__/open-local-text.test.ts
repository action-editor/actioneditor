import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectOfficeFormat } from "../lib/io/detect-office-format";
import {
	remoteSaveFileName,
	remoteSourceFromSearchParams,
} from "../lib/io/remote-source";
import {
	blocksFromPlainText,
	openLocalTextFile,
} from "../lib/txt/open-local-text";

describe("plain text in the document editor", () => {
	it("detects txt and markdown by extension even when lines have commas", async () => {
		const prose = "Hello, world.\nThis is a chapter, with commas.\n";
		assert.equal(
			await detectOfficeFormat(
				new Blob([prose], { type: "text/plain" }),
				"ch.txt",
			),
			"txt",
		);
		assert.equal(
			await detectOfficeFormat(
				new Blob([prose], { type: "text/markdown" }),
				"ch.md",
			),
			"md",
		);
	});

	it("treats extensionless prose as text, not unknown", async () => {
		const fmt = await detectOfficeFormat(
			new Blob(["Just a paragraph of notes.\nAnother line."], {
				type: "text/plain",
			}),
			"notes",
		);
		assert.equal(fmt, "txt");
	});

	it("turns markdown headings and bullets into layout blocks", () => {
		const blocks = blocksFromPlainText(
			"# Title\n\n## Section\n\nA paragraph.\n\n- first\n- second\n",
			true,
		);
		assert.deepEqual(
			blocks
				.filter((b) => b.type === "paragraph")
				.map((b) => {
					if (b.type !== "paragraph") return "";
					return `${b.bold ? "B" : "n"}:${b.fontSize ?? 12}:${b.text}`;
				}),
			[
				"B:22:Title",
				"B:18:Section",
				"n:12:A paragraph.",
				"n:12:• first",
				"n:12:• second",
			],
		);
	});

	it("lays out a text file as pages", async () => {
		const file = new File(["# Hello\n\nBody copy here."], "chapter.md", {
			type: "text/markdown",
		});
		const doc = await openLocalTextFile(file, { markdown: true });
		assert.equal(doc.kind, "pages");
		assert.equal(doc.sourceKind, "md");
		assert.equal(doc.title, "chapter");
		assert.ok(doc.pages.length >= 1);
		assert.ok(
			doc.elements.some(
				(el) => el.type === "text" && el.text.includes("Hello"),
			),
		);
		assert.ok(
			doc.elements.some((el) => el.type === "text" && el.text.includes("Body")),
		);
	});
});

describe("remote source helpers", () => {
	it("reads open-query params", () => {
		const ref = remoteSourceFromSearchParams(
			new URLSearchParams({
				name: "09-paying-users-out-whop.txt",
				url: "https://filesafe.space/x/chapter.txt",
				provider: "SharedStorage",
				sourceId: "__shared_storage__",
				parentFolderId: "folder-1",
			}),
		);
		assert.ok(ref);
		assert.equal(ref?.filename, "09-paying-users-out-whop.txt");
		assert.equal(ref?.provider, "SharedStorage");
		assert.equal(ref?.parentFolderId, "folder-1");
	});

	it("rejects a query with no name or URL", () => {
		assert.equal(remoteSourceFromSearchParams(new URLSearchParams()), null);
		assert.equal(
			remoteSourceFromSearchParams(new URLSearchParams({ name: "a.txt" })),
			null,
		);
	});

	it("builds a safe save-back filename", () => {
		assert.equal(
			remoteSaveFileName(
				{ filename: "old.txt" },
				"Chapter 1: Feasibility",
				"docx",
			),
			"Chapter 1- Feasibility.docx",
		);
	});
});
