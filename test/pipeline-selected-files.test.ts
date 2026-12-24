/**
 * Canonical pipeline selectedFiles source ids — rematch persisted
 * SharedStorage / HighLevel handoff rows under the Sources accordion.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	normalizeSelectedFileSource,
	normalizeSelectedFilesRecord,
	omitSelectedFilesForSource,
	SHARED_STORAGE_SOURCE_ID,
	selectedFileBelongsToSource,
	selectedFileCompositeKey,
	selectedFileFromVisibleItem,
	selectedFileLookupKey,
} from "../lib/pipeline/selected-files";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("SharedStorage always uses the My Files sentinel", () => {
	assert.deepEqual(
		normalizeSelectedFileSource(
			"SharedStorage",
			"bcb270bf-2f93-4cc9-b111-aaaaaaaaaaaa",
		),
		{ provider: "SharedStorage", sourceId: SHARED_STORAGE_SOURCE_ID },
	);
	assert.deepEqual(
		normalizeSelectedFileSource("SharedStorage", SHARED_STORAGE_SOURCE_ID),
		{ provider: "SharedStorage", sourceId: SHARED_STORAGE_SOURCE_ID },
	);
});

test("HighLevel literal handoff remaps to SharedStorage", () => {
	assert.deepEqual(normalizeSelectedFileSource("HighLevel", "HighLevel"), {
		provider: "SharedStorage",
		sourceId: SHARED_STORAGE_SOURCE_ID,
	});
	assert.deepEqual(
		normalizeSelectedFileSource(
			"HighLevel",
			"HighLevel",
			"https://assets.cdn.filesafe.space/testSharedLocation01/media/abc.mp4",
		),
		{ provider: "SharedStorage", sourceId: SHARED_STORAGE_SOURCE_ID },
	);
	assert.deepEqual(
		normalizeSelectedFileSource("HighLevel", "5KkiuLGjcGm2jAUqq7k7"),
		{ provider: "HighLevel", sourceId: "5KkiuLGjcGm2jAUqq7k7" },
	);
});

test("normalizeSelectedFilesRecord rewrites keys so the accordion rematches", () => {
	const raw = {
		"conn-1::file-1": {
			fileId: "file-1",
			sourceId: "conn-1",
			provider: "HighLevel",
			name: "clip.mp4",
		},
		"HighLevel::file-2": {
			fileId: "file-2",
			sourceId: "HighLevel",
			provider: "HighLevel",
			name: "take.mp4",
		},
	};
	const next = normalizeSelectedFilesRecord(raw);
	assert.deepEqual(Object.keys(next).sort(), [
		`${SHARED_STORAGE_SOURCE_ID}::file-2`,
		"conn-1::file-1",
	].sort());
	assert.equal(
		selectedFileBelongsToSource(next["conn-1::file-1"], "conn-1", "HighLevel"),
		true,
	);
	assert.equal(
		selectedFileBelongsToSource(
			next[`${SHARED_STORAGE_SOURCE_ID}::file-2`],
			SHARED_STORAGE_SOURCE_ID,
			"SharedStorage",
		),
		true,
	);
	assert.equal(
		selectedFileCompositeKey(SHARED_STORAGE_SOURCE_ID, "file-2"),
		`${SHARED_STORAGE_SOURCE_ID}::file-2`,
	);
});

test("omitSelectedFilesForSource drops one accordion without touching others", () => {
	const locationId = "conn-1";
	const files = {
		[`${locationId}::file-1`]: {
			fileId: "file-1",
			sourceId: locationId,
			provider: "HighLevel",
		},
		[`${SHARED_STORAGE_SOURCE_ID}::file-2`]: {
			fileId: "file-2",
			sourceId: SHARED_STORAGE_SOURCE_ID,
			provider: "SharedStorage",
		},
		[`${SHARED_STORAGE_SOURCE_ID}::file-3`]: {
			fileId: "file-3",
			sourceId: SHARED_STORAGE_SOURCE_ID,
			provider: "SharedStorage",
		},
	};
	const withoutMine = omitSelectedFilesForSource(
		files,
		SHARED_STORAGE_SOURCE_ID,
		"SharedStorage",
	);
	assert.deepEqual(Object.keys(withoutMine), [`${locationId}::file-1`]);
	const withoutLocation = omitSelectedFilesForSource(files, locationId, "HighLevel");
	assert.deepEqual(Object.keys(withoutLocation).sort(), [
		`${SHARED_STORAGE_SOURCE_ID}::file-2`,
		`${SHARED_STORAGE_SOURCE_ID}::file-3`,
	]);
});

test("Sources tab can clear every selected file, or one source at a time", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /clearAllSelected/);
	assert.match(tab, /clearSourceSelected/);
	assert.match(tab, /\{t\("deselectAll"\)\}/);
	assert.match(read("lib/i18n/messages/en/pipelineSources.json"), /"deselectAll": "Deselect all"/);
	assert.match(
		tab,
		/onClick=\{\(\) => clearSourceSelected\(src\.id, src\.provider\)\}/,
	);
});

test("Sources accordion does not re-open when the user collapses it", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.doesNotMatch(tab, /if \(sources\.length > 0 && !expandedSourceId\)/);
	assert.match(tab, /didAutoExpandRef/);
	const cloud = read("packages/actioneditor-editor/editor/CloudSourcesSection.tsx");
	assert.match(cloud, /if \(v\) closeSource\(\)/);
	assert.match(cloud, />\{t\("accounts"\)\}</);
	assert.match(read("lib/i18n/messages/en/pipelineSources.json"), /"accounts": "Accounts"/);
});

test("a viewer's group of the owner's files stays open: the open group is checked against the groups shown", () => {
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /const shownSources = restrictToSelection \? sharedFileGroups : fileSources;/);
	assert.match(tab, /!shownSources\.some\(\(s\) => s\.id === expandedSourceId\)/);
	assert.doesNotMatch(tab, /!fileSources\.some\(\(s\) => s\.id === expandedSourceId\)/);
});

test("source file rows open an in-page preview box like social / MCP", async () => {
	const { previewKindForSourceFile, canPreviewSourceFile } = await import(
		"../packages/actioneditor-editor/editor/source-file-preview"
	);
	assert.equal(previewKindForSourceFile("walk.mp4"), "video");
	assert.equal(previewKindForSourceFile("still.jpeg", "image/jpeg"), "image");
	// Text, sheets, and PDFs became preview kinds of their own when the
	// /document editor landed, so a non-media file is no longer "no preview".
	assert.equal(previewKindForSourceFile("notes.txt"), "text");
	assert.equal(previewKindForSourceFile("rows.csv"), "sheet");
	assert.equal(previewKindForSourceFile("mystery.xyz"), null);
	assert.equal(
		canPreviewSourceFile({
			name: "clip.mp4",
			url: "https://example.com/clip.mp4",
		}),
		true,
	);
	assert.equal(canPreviewSourceFile({ name: "clip.mp4" }), false);

	const dialog = read(
		"packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx",
	);
	assert.match(dialog, /data-tour="source-file-preview"/);
	assert.match(dialog, /DialogContent/);

	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /canPreviewSourceFile/);
	assert.doesNotMatch(tab, /isCampaign && item\.url && isMedia/);

	const cloud = read("packages/actioneditor-editor/editor/CloudSourcesSection.tsx");
	assert.match(cloud, /onPreview/);
	assert.match(cloud, /SourceFilePreviewDialog/);
});

test("Select all / Clear keys match a hand check", () => {
	const srcId = "conn-1";
	const key = selectedFileLookupKey("HighLevel", srcId, "media-1");
	assert.equal(key, `${srcId}::media-1`);
	assert.deepEqual(
		selectedFileFromVisibleItem("HighLevel", srcId, {
			id: "media-1",
			name: "talk.mp4",
			url: "https://ex/talk.mp4",
			contentType: "video/mp4",
		}),
		{
			fileId: "media-1",
			sourceId: srcId,
			provider: "HighLevel",
			name: "talk.mp4",
			url: "https://ex/talk.mp4",
			contentType: "video/mp4",
		},
	);
	const tab = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /setVisibleFilesSelected/);
	assert.match(tab, /clearSourceSelected/);
	assert.match(tab, /selectedFileLookupKey/);
	assert.doesNotMatch(tab, /Follow campaign guidelines/);
});
