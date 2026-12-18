/**
 * source_create_document writes markdown into My Files and optionally merges
 * a SharedStorage ref onto a project's source kit. These tests hold the
 * filename/kit shape and the markdown → .txt fallback — not GHL itself.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	asPlainTextFilename,
	createDocumentSource,
	documentRefFromKitFile,
	documentRefFromListedFile,
	documentRefsFromKit,
	encodeDocumentMarkdown,
	findDocumentRef,
	isAllowedDocumentUrl,
	isDocumentFilename,
	MAX_DOCUMENT_MARKDOWN_CHARS,
	mergeDocumentRefs,
	replaceKitDocument,
	sharedDocumentSourceRef,
	slugDocumentFilename,
	type DocumentUploadFn,
} from "../lib/mcp/create-document";
import { SHARED_STORAGE_SOURCE_ID } from "../lib/pipeline/selected-files";
import { sourceTools } from "../lib/mcp/tools/sources";

const tool = sourceTools.find((t) => t.name === "source_create_document");
const listTool = sourceTools.find((t) => t.name === "source_list_documents");
const getTool = sourceTools.find((t) => t.name === "source_get_document");
const updateTool = sourceTools.find((t) => t.name === "source_update_document");

function uploadMock(
	opts: {
		failFirst?: boolean;
		url?: string;
		mediaId?: string;
		calls?: Array<Record<string, unknown>>;
	} = {},
): DocumentUploadFn {
	const calls = opts.calls ?? [];
	let attempts = 0;
	return async (params) => {
		attempts += 1;
		calls.push({ ...params, attempt: attempts });
		if (opts.failFirst && attempts === 1) {
			throw new Error("markdown rejected");
		}
		return {
			url: opts.url ?? "https://filesafe.space/testSharedLocation01/doc.md",
			ghl: { mediaId: opts.mediaId ?? "media_chapter", locationId: "testSharedLocation01" },
		};
	};
}

test("source_create_document is a server tool with title + markdown", () => {
	assert.ok(tool, "source_create_document is registered");
	assert.equal(tool?.runtime, "server");
	const props = tool?.inputSchema.properties as Record<string, unknown>;
	assert.ok(props.title);
	assert.ok(props.markdown);
	assert.ok(props.createFolderName);
	assert.ok(props.parentFolderId);
	assert.ok(props.pipelineId);
	assert.deepEqual(tool?.inputSchema.required, ["title", "markdown"]);
	assert.match(
		String(tool?.description),
		/source_add_from_url/,
		"description steers agents away from the media-only ingest tool",
	);
});

test("slugDocumentFilename slugs the title and keeps an explicit extension", () => {
	assert.equal(
		slugDocumentFilename("01. Vibe Coding!"),
		"01-vibe-coding.md",
	);
	assert.equal(
		slugDocumentFilename("Anything", "01-vibe-coding.md"),
		"01-vibe-coding.md",
	);
	assert.equal(slugDocumentFilename("X", "notes"), "notes.md");
	assert.equal(asPlainTextFilename("01-vibe-coding.md"), "01-vibe-coding.txt");
});

test("encodeDocumentMarkdown is UTF-8 text/markdown", () => {
	const { bytes, contentType } = encodeDocumentMarkdown("# Hello — café");
	assert.equal(contentType, "text/markdown");
	assert.equal(new TextDecoder().decode(bytes), "# Hello — café");
});

test("sharedDocumentSourceRef keys My Files the way the Sources accordion does", () => {
	const ref = sharedDocumentSourceRef({
		fileId: "media_1",
		url: "https://filesafe.space/testSharedLocation01/ch.md",
		name: "Chapter 1",
		contentType: "text/markdown",
	});
	assert.equal(ref.key, `${SHARED_STORAGE_SOURCE_ID}::media_1`);
	assert.equal(ref.files[ref.key].provider, "SharedStorage");
	assert.equal(ref.files[ref.key].sourceId, SHARED_STORAGE_SOURCE_ID);
});

test("createDocumentSource uploads markdown and merges the kit when pipelineId is set", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const kitMerges: Array<{ pipelineId: string; files: unknown }> = [];
	const created = await createDocumentSource({
		userId: "user_1",
		title: "Vibe coding",
		markdown: "# Chapter\n\nHello.",
		filename: "01-vibe-coding.md",
		pipelineId: "pipe_1",
		upload: uploadMock({ calls, mediaId: "ghl_doc_1" }),
		addToPipelineKit: async (pipelineId, files) => {
			kitMerges.push({ pipelineId, files });
		},
	});
	assert.equal(created.fileId, "ghl_doc_1");
	assert.equal(created.provider, "SharedStorage");
	assert.equal(created.sourceId, SHARED_STORAGE_SOURCE_ID);
	assert.equal(created.selectedKey, `${SHARED_STORAGE_SOURCE_ID}::ghl_doc_1`);
	assert.equal(created.hosted, true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].contentType, "text/markdown");
	assert.equal(calls[0].filename, "01-vibe-coding.md");
	assert.equal(kitMerges.length, 1, "the pipeline kit is merged exactly once");
	assert.equal(kitMerges[0].pipelineId, "pipe_1");
});

test("createDocumentSource falls back to .txt when markdown upload is rejected", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const created = await createDocumentSource({
		userId: "user_1",
		title: "Notes",
		markdown: "body",
		filename: "notes.md",
		upload: uploadMock({ failFirst: true, calls, mediaId: "ghl_txt" }),
	});
	assert.equal(created.contentType, "text/plain");
	assert.equal(created.selectedKey, null);
	assert.equal(calls.length, 2);
	assert.equal(calls[1].filename, "notes.txt");
	assert.equal(calls[1].contentType, "text/plain");
});

test("createFolderName is resolved before upload", async () => {
	const calls: Array<Record<string, unknown>> = [];
	const created = await createDocumentSource({
		userId: "user_1",
		title: "Ch",
		markdown: "x",
		createFolderName: "Create Apps With AI",
		upload: uploadMock({ calls }),
		ensureFolder: async (userId, name) => {
			assert.equal(userId, "user_1");
			assert.equal(name, "Create Apps With AI");
			return "folder_course";
		},
	});
	assert.equal(created.parentFolderId, "folder_course");
	assert.equal(calls[0].parentFolderId, "folder_course");
});

test("source_list/get/update_document are server tools", () => {
	assert.ok(listTool && getTool && updateTool);
	assert.equal(listTool?.runtime, "server");
	assert.equal(getTool?.runtime, "server");
	assert.equal(updateTool?.runtime, "server");
	assert.deepEqual(updateTool?.inputSchema.required, ["markdown"]);
	assert.match(String(getTool?.description), /source_update_document/);
	assert.match(String(updateTool?.description), /source_create_document/);
});

test("document helpers recognize My Files text and reject media", () => {
	assert.equal(isDocumentFilename("09-paying-users-out-whop.txt"), true);
	assert.equal(isDocumentFilename("brief.md", "text/markdown"), true);
	assert.equal(isDocumentFilename("clip.mp4"), false);
	assert.equal(
		isAllowedDocumentUrl(
			"https://assets.cdn.filesafe.space/testSharedLocation01/media/ch.txt",
		),
		true,
	);
	assert.equal(isAllowedDocumentUrl("https://example.com/ch.txt"), false);
	const listed = documentRefFromListedFile({
		id: "media_ch",
		name: "01-vibe-coding.txt",
		url: "https://filesafe.space/testSharedLocation01/media/ch.txt",
		contentType: "text/plain",
		parentId: "folder_course",
	});
	assert.equal(listed?.fileId, "media_ch");
	assert.equal(listed?.parentFolderId, "folder_course");
	assert.equal(
		documentRefFromListedFile({
			id: "vid",
			name: "take.mp4",
			url: "https://filesafe.space/x/take.mp4",
		}),
		null,
	);
});

test("kit document lookup matches fileId then name", () => {
	const refs = documentRefsFromKit({
		[`${SHARED_STORAGE_SOURCE_ID}::a`]: {
			fileId: "a",
			sourceId: SHARED_STORAGE_SOURCE_ID,
			provider: "SharedStorage",
			name: "01-vibe-coding.txt",
			url: "https://filesafe.space/x/01.txt",
			contentType: "text/plain",
		},
		[`${SHARED_STORAGE_SOURCE_ID}::b`]: {
			fileId: "b",
			sourceId: SHARED_STORAGE_SOURCE_ID,
			provider: "SharedStorage",
			name: "clip.mp4",
			url: "https://filesafe.space/x/clip.mp4",
		},
	});
	assert.equal(refs.length, 1);
	assert.equal(findDocumentRef(refs, { fileId: "a" })?.name, "01-vibe-coding.txt");
	assert.equal(findDocumentRef(refs, { name: "vibe-coding" })?.fileId, "a");
	assert.equal(documentRefFromKitFile(refs[0]!)?.fileId, "a");
	const merged = mergeDocumentRefs(refs, [
		{
			...refs[0]!,
			parentFolderId: "folder_course",
		},
	]);
	assert.equal(merged[0]?.parentFolderId, "folder_course");
});

test("replaceKitDocument drops the old key and adds the new file", () => {
	const next = replaceKitDocument(
		{
			old: {
				fileId: "old",
				sourceId: SHARED_STORAGE_SOURCE_ID,
				provider: "SharedStorage",
				name: "ch.txt",
				url: "https://filesafe.space/x/old.txt",
			},
			keep: {
				fileId: "keep",
				sourceId: SHARED_STORAGE_SOURCE_ID,
				provider: "SharedStorage",
				name: "other.txt",
				url: "https://filesafe.space/x/other.txt",
			},
		},
		"old",
		{
			new: {
				fileId: "new",
				sourceId: SHARED_STORAGE_SOURCE_ID,
				provider: "SharedStorage",
				name: "ch.txt",
				url: "https://filesafe.space/x/new.txt",
			},
		},
	);
	assert.equal("old" in next, false);
	assert.equal(next.new?.fileId, "new");
	assert.equal(next.keep?.fileId, "keep");
});

test("empty or oversized markdown is rejected", async () => {
	await assert.rejects(
		() =>
			createDocumentSource({
				userId: "u",
				title: "T",
				markdown: "   ",
				upload: uploadMock(),
			}),
		/markdown is required/,
	);
	await assert.rejects(
		() =>
			createDocumentSource({
				userId: "u",
				title: "T",
				markdown: "x".repeat(MAX_DOCUMENT_MARKDOWN_CHARS + 1),
				upload: uploadMock(),
			}),
		/too long/,
	);
});
