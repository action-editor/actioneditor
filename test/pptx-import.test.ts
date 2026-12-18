/**
 * lib/template/pptx-import.ts: what the PowerPoint import dialog and the
 * Sources buttons share. The
 * address that carries a deck into the editor must come off once read, and
 * the conversion run must hand each file to the store once, with a name and
 * type the store can keep it under.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	canImportPptxSource,
	convertPptxDeck,
	cropPicture,
	isPptxFile,
	mimeForMediaPath,
	pptxDownloadUrl,
	type PptxImportProgress,
	pptxNoteLine,
	pptxVideoSize,
	type PptxStoredFile,
	pptxImportQuery,
	readPptxDeck,
	takePptxImportFromSearch,
	templateNameForDeck,
} from "../lib/template/pptx-import";
import { pptxTestDeck } from "./fixtures/pptx-deck";

test("which files are decks, and which Sources decks can be fetched", () => {
	assert.equal(isPptxFile("Q3 review.PPTX"), true);
	assert.equal(isPptxFile("old.ppt"), false, "the binary .ppt cannot be read");
	assert.equal(isPptxFile("download", "application/vnd.openxmlformats-officedocument.presentationml.presentation"), true);
	assert.equal(canImportPptxSource({ name: "a.pptx", provider: "Local", fileId: "x" }), true);
	assert.equal(canImportPptxSource({ name: "a.pptx", provider: "Local" }), false);
	assert.equal(canImportPptxSource({ name: "a.pptx", provider: "HighLevel", url: "https://x/a.pptx" }), true);
	assert.equal(canImportPptxSource({ name: "a.pptx", provider: "HighLevel" }), false);
	assert.equal(canImportPptxSource({ name: "a.docx", url: "https://x/a.docx" }), false);
});

test("a deck in the address is read once and taken off, the rest of the query kept", () => {
	const source = { name: "Deck & co.pptx", url: "https://files.example/a b.pptx", provider: "HighLevel", sourceId: "loc1" };
	const search = `?from=guest&${pptxImportQuery(source)}&project=local_1`;
	const { source: read, rest } = takePptxImportFromSearch(search);
	assert.deepEqual(read, { ...source, fileId: undefined, contentType: undefined });
	assert.equal(rest, "?from=guest&project=local_1");

	assert.deepEqual(takePptxImportFromSearch("?from=guest"), { source: null, rest: "?from=guest" });
	// The flag with a deck that cannot be fetched: nothing to import, still taken off.
	assert.deepEqual(takePptxImportFromSearch("?pptxImport=1&pptxName=a.pptx"), { source: null, rest: "" });
});

test("media types and template names", () => {
	assert.equal(mimeForMediaPath("ppt/media/image3.jpeg", "picture"), "image/jpeg");
	assert.equal(mimeForMediaPath("ppt/media/media1.mp4", "video"), "video/mp4");
	assert.equal(mimeForMediaPath("ppt/media/unknown", "audio"), "audio/mpeg");
	assert.equal(templateNameForDeck("Quarterly review.pptx"), "Quarterly review");
	assert.equal(templateNameForDeck(".pptx"), "PowerPoint");
});

test("without a browser to draw with, a picture is kept whole", async () => {
	const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
	const out = await cropPicture(blob, { left: 0.1, top: 0, right: 0, bottom: 0 });
	assert.equal(out.cropped, false);
	assert.equal(out.blob, blob);
});

test("a run reads, builds and stores each file once, then names it after the item", async () => {
	const progress: PptxImportProgress[] = [];
	const deck = await readPptxDeck(await pptxTestDeck(), (p) => progress.push(p));
	assert.deepEqual(
		progress.filter((p) => p.phase === "reading").map((p) => (p.phase === "reading" ? p.slide : 0)),
		[1, 2],
	);

	const stored: PptxStoredFile[] = [];
	const result = await convertPptxDeck(deck, {
		includeHidden: true,
		store: async (f) => {
			stored.push(f);
			return `local://${stored.length}`;
		},
		onProgress: (p) => progress.push(p),
	});
	assert.equal(result.scenes.length, 2);
	assert.deepEqual(
		stored.map((f) => [f.filename, f.contentType, f.kind]).sort(),
		[
			["Clip 9.mp4", "video/mp4", "video"],
			["Picture 13.png", "image/png", "picture"],
		],
	);
	assert.equal(result.stored, 2);
	assert.ok(progress.some((p) => p.phase === "building" && p.slide === 2 && p.total === 2));
	assert.ok(progress.some((p) => p.phase === "storing" && p.stored === 2));

	// A store that cannot keep a file: the clip is left out and the report says so.
	const failed = await convertPptxDeck(deck, { store: async () => null });
	assert.ok(failed.notes.some((n) => n.code === "media_missing" && n.item === "Picture 13"));
	assert.equal(failed.stored, 0);
});

test("sizes, Sources links and report lines for the Director", async () => {
	assert.deepEqual(pptxVideoSize({ width: 720, height: 540 }, "deck"), { width: 1440, height: 1080 });
	assert.deepEqual(pptxVideoSize({ width: 720, height: 540 }, "vertical"), { width: 1080, height: 1920 });
	assert.equal(await pptxDownloadUrl({ name: "a.pptx", url: " https://x/a.pptx " }), "https://x/a.pptx");
	await assert.rejects(pptxDownloadUrl({ name: "a.pptx" }), /No download link/);
	assert.equal(
		pptxNoteLine({ slide: 2, item: "Chart 11", code: "chart_left_out" }),
		"Slide 2: Chart 11 (a chart) was left out: the deck has no picture of it",
	);
	assert.equal(pptxNoteLine({ slide: 3, item: null, code: "animations" }), "Slide 3 has PowerPoint animations; they were not brought in");
});
