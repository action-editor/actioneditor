import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseDelimitedPreview } from "../packages/actioneditor-editor/editor/source-sheet-preview";
import { selectionAfterDoubleClick } from "../packages/actioneditor-editor/editor/SyncedTranscriptPane";
import {
	adjacentSourcePreview,
	canEditSourceInDocument,
	canPreviewSourceFile,
	documentEditorOpenHref,
	logicalPreviewKey,
	openSourcePreview,
	previewableSourceFiles,
	previewKindForSourceFile,
	sourceFileThumbSrc,
	sourcePreviewKey,
} from "../packages/actioneditor-editor/editor/source-file-preview";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("the content type outranks the extension when they disagree", () => {
	assert.equal(previewKindForSourceFile("1790780199502_mic-recording.webm", "audio/webm"), "audio");
	assert.equal(previewKindForSourceFile("screen-recording.webm", "video/webm"), "video");
	assert.equal(previewKindForSourceFile("screen-recording.webm"), "video");
	assert.equal(previewKindForSourceFile("clip.mp4", "application/octet-stream"), "video");
});

test("icon tiles use a public URL for images and videos", () => {
	assert.equal(
		sourceFileThumbSrc({
			name: "still.jpg",
			url: "https://cdn.example/still.jpg",
			contentType: "image/jpeg",
		}),
		"https://cdn.example/still.jpg",
	);
	assert.equal(
		sourceFileThumbSrc({
			name: "clip.mp4",
			url: "https://cdn.example/clip.mp4",
		}),
		"https://cdn.example/clip.mp4",
	);
	assert.equal(
		sourceFileThumbSrc({
			name: "voice.mp3",
			url: "https://cdn.example/voice.mp3",
		}),
		null,
	);
	assert.equal(sourceFileThumbSrc({ name: "still.jpg" }), null);
});

test("documents open in the full /document editor", () => {
	const chapter = {
		name: "09-paying-users-out-whop.txt",
		url: "https://filesafe.space/testSharedLocation01/media/chapter.txt",
		contentType: "text/plain",
		fileId: "media-1",
		provider: "SharedStorage",
		sourceId: "__shared_storage__",
	};
	assert.equal(canEditSourceInDocument(chapter), true);
	assert.equal(canEditSourceInDocument({ name: "clip.mp4", url: "https://x" }), false);
	assert.equal(
		canEditSourceInDocument({
			name: "brief.docx",
			url: "https://filesafe.space/x/brief.docx",
		}),
		true,
	);
	const href = documentEditorOpenHref(chapter, { parentFolderId: "folder-1" });
	assert.ok(href?.startsWith("/document/open?"));
	assert.ok(href?.includes("name=09-paying-users-out-whop.txt"));
	assert.ok(href?.includes("parentFolderId=folder-1"));
	assert.ok(href?.includes("provider=SharedStorage"));
});

test("text and PDF sources are previewable", () => {
	assert.equal(
		previewKindForSourceFile("chapter.txt", "text/plain"),
		"text",
	);
	assert.equal(previewKindForSourceFile("chapter.md"), "text");
	assert.equal(previewKindForSourceFile("brief.pdf"), "pdf");
	assert.equal(previewKindForSourceFile("budget.csv", "text/csv"), "sheet");
	assert.equal(previewKindForSourceFile("model.xlsx"), "sheet");
	assert.equal(
		canPreviewSourceFile({
			name: "09-paying-users-out-whop.txt",
			url: "https://filesafe.space/testSharedLocation01/media/chapter.txt",
			contentType: "text/plain",
		}),
		true,
	);
});

test("extensionless HighLevel stills are previewable images", () => {
	assert.equal(
		previewKindForSourceFile(
			"file",
			undefined,
			"https://filesafe.space/abc123",
		),
		"image",
	);
	assert.equal(
		canPreviewSourceFile({
			name: "file",
			url: "https://filesafe.space/abc123",
		}),
		true,
	);
});

test("Sources icon view renders through SourceFileThumb", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.ok(
		/import \{ SourceFileThumb \} from "\.\/SourceFileThumb"/.test(tab),
		"the tab imports the shared thumb",
	);
	assert.ok(
		/<SourceFileThumb/.test(tab),
		"icon tiles render the thumb instead of a bare type icon",
	);
	const dialog = read(
		"packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx",
	);
	assert.match(dialog, /embedded \? \(/);
	assert.match(dialog, /siblings/);
	assert.match(dialog, /ArrowLeft/);
	assert.match(dialog, /SourcePreviewChevrons/);
	assert.match(dialog, /SyncedTranscriptPane/);
	assert.match(dialog, /onTimeUpdate/);
	assert.match(dialog, /Part/);
	assert.match(dialog, /!file\?\.provider/);
	assert.doesNotMatch(
		dialog,
		/if \(embedded\) \{[\s\S]*SyncedTranscriptPane/,
		"embedded overlay does not mount the transcript pane",
	);

	const thumb = read("packages/actioneditor-editor/editor/SourceFileThumb.tsx");
	assert.ok(/<img/.test(thumb) && /<video/.test(thumb));
	assert.ok(
		/IntersectionObserver/.test(thumb),
		"media is not requested until the tile is near the viewport",
	);
});

test("preview playlist wraps and skips non-previewable files", () => {
	const a = { name: "a.jpg", url: "https://cdn.example/a.jpg" };
	const b = { name: "b.mp4", url: "https://cdn.example/b.mp4" };
	const notes = { name: "notes.zip", url: "https://cdn.example/c.zip" };
	const siblings = previewableSourceFiles([a, notes, b]);
	assert.deepEqual(
		siblings.map((s) => s.name),
		["a.jpg", "b.mp4"],
	);
	assert.equal(adjacentSourcePreview(a, siblings, 1)?.name, "b.mp4");
	assert.equal(adjacentSourcePreview(b, siblings, 1)?.name, "a.jpg");
	assert.equal(adjacentSourcePreview(a, siblings, -1)?.name, "b.mp4");
	assert.equal(adjacentSourcePreview(a, [a], 1), null);
	assert.equal(adjacentSourcePreview(a, [], 1), null);
});

test("openSourcePreview keys files by id then url", () => {
	assert.equal(
		sourcePreviewKey({ name: "still.jpg", fileId: "abc", url: "https://x" }),
		"id:abc",
	);
	assert.equal(
		sourcePreviewKey({
			name: "still.jpg",
			url: "https://cdn.example/still.jpg",
		}),
		"url:https://cdn.example/still.jpg",
	);
	const file = { name: "clip.mp4", url: "https://cdn.example/clip.mp4" };
	const session = openSourcePreview(file, [
		{ name: "notes.zip", url: "https://cdn.example/notes.zip" },
		file,
		{ name: "other.jpg", url: "https://cdn.example/other.jpg" },
	]);
	assert.equal(session.siblings.length, 2);
	assert.equal(session.file.name, "clip.mp4");
	assert.equal(
		adjacentSourcePreview(file, session.siblings, 1)?.name,
		"other.jpg",
	);
});

test("preview dialog keeps folder chevrons and wires a synced transcript pane", () => {
	const dialog = read(
		"packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx",
	);
	assert.match(dialog, /canNav \?[\s\S]{0,40}<SourcePreviewChevrons/);
	assert.match(dialog, /adjacentSourcePreview/);
	assert.match(dialog, /wordsForPart/);
	assert.match(dialog, /replaceWordsInRange/);
	assert.match(dialog, /Apply for everyone|onApply/);
	assert.match(dialog, /transcript\/edits-client/);

	const pane = read("packages/actioneditor-editor/editor/SyncedTranscriptPane.tsx");
	assert.match(pane, /activeWordIndex/);
	assert.match(pane, /scrollIntoView/);
	assert.match(pane, /onSeek/);
	assert.match(pane, /t\("applyForEveryone"\)/);
	assert.match(pane, /t\("copyTranscriptText"\)/);
	const paneCopy = read("lib/i18n/messages/en/editorPanelsB.json");
	assert.match(paneCopy, /"applyForEveryone": "Apply for everyone"/);
	assert.match(paneCopy, /"copyTranscriptText": "Copy transcript text"/);
	assert.match(
		pane,
		/copied \? t\("copied"\) : t\("copyAll"\)[\s\S]{0,2000}\{editing \?/,
		"Copy all sits next to Edit in the transcript toolbar",
	);

	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /transcriber\.viewTranscript"\)/);
	assert.match(tab, /onViewTranscript/);

	assert.match(read("lib/i18n/messages/en/pipelineSources.json"), /"viewTranscript": "View transcript"/);
	assert.match(dialog, /playableParts/);
	assert.match(dialog, /kind === "text"/);
	assert.match(dialog, /kind === "pdf"/);
	assert.match(dialog, /kind === "sheet"/);
	assert.match(tab, /onDoubleClick/);
	assert.match(tab, /t\("fileItem\.edit"\)/);
	assert.match(read("lib/i18n/messages/en/pipelineSources.json"), /"edit": "Edit in document editor"/);
	assert.match(tab, /openSourceInDocumentEditor/);
	assert.match(dialog, /t\("editInDocumentEditor"\)/);
	assert.match(read("lib/i18n/messages/en/editorPanelsB.json"), /"editInDocumentEditor": "Edit in document editor"/);
	assert.match(dialog, /resolveTranscriptOwnerId/);
	assert.match(dialog, /siblingsCoverParts/);
	assert.match(
		dialog,
		/min-h-\[max\(240px,40vh\)\]/,
		"the video stage needs a height or a split part renders as a black strip",
	);
	assert.doesNotMatch(dialog, /of \{parts\.length\}/);
});

test("double-click marks a start, then highlights through the last word", () => {
	const start = selectionAfterDoubleClick(null, false, 2);
	assert.deepEqual(start, { anchor: 2, focus: 2, awaitingEnd: true });
	const range = selectionAfterDoubleClick(start.anchor, start.awaitingEnd, 7);
	assert.deepEqual(range, { anchor: 2, focus: 7, awaitingEnd: false });
	const backward = selectionAfterDoubleClick(7, true, 1);
	assert.deepEqual(backward, { anchor: 7, focus: 1, awaitingEnd: false });
});

test("part 2 of a split source shares the logical preview key", () => {
	const a = {
		name: "talk.mp4",
		fileId: "p1",
		provider: "HighLevel",
		sourceId: "conn",
	};
	const b = {
		name: "talk.part2of3.mp4",
		fileId: "p2",
		provider: "HighLevel",
		sourceId: "conn",
	};
	assert.equal(logicalPreviewKey(a), logicalPreviewKey(b));
	assert.notEqual(sourcePreviewKey(a), sourcePreviewKey(b));
});

test("CSV preview parses quoted commas into a grid", () => {
	const grid = parseDelimitedPreview(
		'name,note\n"Smith, Ann","hello, world"',
		",",
	);
	assert.equal(grid.rows.length, 2);
	assert.deepEqual(grid.rows[0], ["name", "note"]);
	assert.deepEqual(grid.rows[1], ["Smith, Ann", "hello, world"]);
});
