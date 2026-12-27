/**
 * Moving a source file. HighLevel cannot move at all (its
 * update calls answer 200 and leave the folder alone), so a move is a copy,
 * a confirm, a repoint of every saved reference, then a delete. A chunked
 * upload has to take every hidden part with it.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaFunction } from "./helpers/schema-sql";
import {
	fileIdsToMove,
	movedFileName,
	partMoveError,
	sharedStorageDestination,
} from "../lib/source/file-move";

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

test("My Files root is the user's folder, not the shared location root", () => {
	assert.equal(sharedStorageDestination("user-root", null), "user-root");
	assert.equal(sharedStorageDestination("user-root", ""), "user-root");
	assert.equal(sharedStorageDestination("user-root", "0"), "user-root");
	assert.equal(sharedStorageDestination("user-root", "user-root"), "user-root");
	assert.equal(sharedStorageDestination("user-root", "nested"), "nested");
});

test("a chunked source moves every part, under that part's own name", () => {
	const manifest = {
		version: 1,
		totalDurationSec: 100,
		parts: [
			{
				fileId: "part-1",
				startSec: 0,
				endSec: 60,
				overlapSec: 0,
				durationSec: 60,
			},
			{
				fileId: "part-2",
				startSec: 40,
				endSec: 100,
				overlapSec: 20,
				durationSec: 60,
			},
		],
	};
	assert.deepEqual(fileIdsToMove("part-1", manifest), ["part-1", "part-2"]);
	assert.equal(movedFileName("talk.mp4", "part-1", manifest), "talk.mp4");
	assert.equal(
		movedFileName("talk.mp4", "part-2", manifest),
		"talk.part2of2.mp4",
	);
	assert.equal(
		partMoveError(
			["part-1", "part-2"],
			[{ fileId: "part-2", error: "HighLevel did not confirm the file moved" }],
		),
		"Moved part-1 but not part-2: HighLevel did not confirm the file moved",
	);
	assert.equal(partMoveError(["part-1"], []), null);
});

test("the move route keeps a My Files file and its destination inside the user's tree", () => {
	// The route hands My Files to the person's store (their own folder, or the install's); HighLevel's is integrations/highlevel/my-files.ts.
	assert.match(read("integrations/highlevel/routes/media/move.ts"), /\(await myFilesStoreFor\(userId\)\)\.myFiles\.move\(userId/);
	const route = read("integrations/highlevel/my-files.ts");
	// The index may say yes; only HighLevel's own tree walk says no (integrations/highlevel/folder-index.ts).
	assert.match(route, /fileInTreeThroughIndex/);
	assert.match(route, /folderInTreeThroughIndex/);
	const check = read("integrations/highlevel/folder-index.ts");
	assert.match(check, /deps\.live \?\? isFileInGhlTree/);
	assert.match(check, /deps\.live \?\? isFolderInGhlTree/);
	assert.match(route, /sharedStorageDestination/);
	assert.match(route, /relocateGhlMedia/);
	// Where the file is counts as well as where it goes: every part listed there is taken to be this person's.
	const move = route.slice(route.indexOf("async move("), route.indexOf("async remove("));
	assert.match(move, /for \(const folderId of new Set\(\[toFolderId, fromFolderId\]\)\)[\s\S]*?!\(await inOwnTree\([\s\S]*?MyFilesError\(403/);
	assert.ok(move.indexOf("fileId: opts.id") < move.indexOf("relocateGhlMedia("));
	const mcp = read("lib/mcp/provider-list.ts");
	const byTool = mcp.slice(mcp.indexOf("export async function moveProviderFile("));
	assert.match(byTool, /for \(const folderId of new Set\(\[parentId, fromFolderId\]\)\)[\s\S]*?folderInTreeThroughIndex[\s\S]*?ProviderListError\([^)]*403\)/);
	// The address of a file is what HighLevel lists, never what was sent with the move.
	for (const src of [route.slice(route.indexOf("async move(")), read("integrations/highlevel/routes/media/move.ts")]) assert.doesNotMatch(src, /(opts|body)\.url/);
});

test("a HighLevel move copies, confirms, repoints, then deletes", () => {
	const src = read("integrations/highlevel/media-relocate.ts");
	const order = [
		"uploadToGhlMediaLibrary(",
		"findListed(target, to,",
		"rewriteStorageRefs(",
		"// 4. Only now does the original go.",
	].map((needle) => src.indexOf(needle));
	assert.ok(order.every((at) => at > 0), "every step is present");
	assert.deepEqual([...order].sort((a, b) => a - b), order);
	assert.match(src, /dropCopies/);
	const columns = schemaFunction("storage_ref_columns");
	assert.match(columns, /storage_url_columns\(\)/);
	assert.match(columns, /'external_media_transcripts', 'provider_file_id'/);
	for (const fn of ["replace_storage_ref", "count_storage_refs"]) assert.match(schemaFunction(fn), /user_id = p_user::text/, fn);
	// MCP moves go through HighLevel's own moveHighLevelFile, which relocates.
	const mcp = read("lib/mcp/provider-list.ts");
	assert.doesNotMatch(mcp, /moveGhlMediaWithToken/);
	assert.match(mcp, /moveHighLevelFile/);
	assert.match(read("integrations/highlevel/browse.ts"), /relocateGhlMedia/);
});

test("a library move only accepts a folder in that library", () => {
	const route = read("lib/library-media/item.ts");
	assert.match(route, /\.eq\("library_id", projectId\)/);
	const tool = read("lib/mcp/tools/sources.ts");
	const move = tool.slice(tool.indexOf('name: "source_move"'));
	assert.match(move, /Folder is not in your library/);
	assert.match(move, /fileIdsToMove/);
	assert.match(read("docs/mcp/tool-reference.md"), /`source_move`/);
});

test("every live source file list can move a file, and save-only pickers cannot", () => {
	for (const path of [
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
		"packages/actioneditor-editor/editor/CloudSourcesSection.tsx",
		"packages/actioneditor-editor/editor/LibraryFilePicker.tsx",
		"packages/actioneditor-editor/editor/LibraryImageTree.tsx",
		"packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx",
	]) {
		assert.match(read(path), /MoveSourceFileButton/, path);
	}
	const sources = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	const shared = sources.slice(sources.indexOf("Shared with me"));
	assert.doesNotMatch(shared, /move=\{moveControl/);
	assert.doesNotMatch(
		read("packages/actioneditor-editor/editor/LibraryFolderTree.tsx"),
		/MoveSourceFileButton/,
	);
	assert.doesNotMatch(
		read("app/(embeds)/recorder/destination-picker.tsx"),
		/MoveSourceFileButton/,
	);
});

test("My Files deletes and new folders stay inside the user's tree, as moves do", () => {
	const src = read("integrations/highlevel/my-files.ts");
	const remove = src.slice(src.indexOf("async remove("), src.indexOf("async remove(") + 1500);
	// The tree check comes before the delete: the shared token would delete any account's file.
	assert.ok(remove.indexOf("inOwnTree(") > 0 && remove.indexOf("inOwnTree(") < remove.indexOf("deleteHighLevelMedia("));
	assert.match(remove, /throw new MyFilesError\(403, "That item is not in your files"\)/);
	assert.match(remove, /Your My Files folder can't be deleted/);
	const create = src.slice(src.indexOf("async createFolder("), src.indexOf("async move("));
	assert.ok(create.indexOf("inOwnTree(") < create.indexOf("createGhlMediaFolder("));
	// Duplicate root folders ("{user} (0)") are the user's too.
	assert.match(src, /const roots = \[target\.folder_id, \.\.\.\(await listSharedUserFolderCopies/);
	// The browser says whether it is a folder, so the right check runs.
	assert.match(read("packages/actioneditor-editor/services/pipeline-source-upload.ts"), /media_id: mediaId, is_folder: isFolder/);
});
