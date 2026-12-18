import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isGhlListedChild, sharedUserFolderRank } from "../integrations/highlevel/media-list";

test("GHL children with a missing parentId still belong to the listed folder", () => {
	const folder = "user-root";
	assert.equal(
		isGhlListedChild({ id: "photo-1", parentId: folder }, folder),
		true,
	);
	assert.equal(
		isGhlListedChild({ id: "photo-2", type: "file", parentId: null }, folder),
		true,
		"HighLevel omits parentId on some children of the folder it just listed",
	);
	assert.equal(
		isGhlListedChild(
			{
				id: "other-root",
				type: "folder",
				parentId: null,
				name: "11111111-1111-4111-8111-111111111111",
			},
			folder,
			false,
			true,
		),
		false,
		"a parentless folder named with a user id is another account's My Files root",
	);
	assert.equal(
		isGhlListedChild(
			{
				id: "copy",
				type: "folder",
				parentId: null,
				name: "11111111-1111-4111-8111-111111111111 (0)",
			},
			folder,
			false,
			true,
		),
		false,
		"a HighLevel duplicate of someone else's root stays out of this folder",
	);
	assert.equal(
		isGhlListedChild(
			{
				id: "campaigns",
				type: "folder",
				parentId: null,
				name: "campaigns",
			},
			folder,
			false,
			true,
		),
		false,
		"the shared campaigns bucket is not this user's folder",
	);
	assert.equal(
		isGhlListedChild(
			{
				id: "course",
				type: "folder",
				parentId: null,
				name: "Course videos",
			},
			folder,
			false,
			true,
		),
		true,
		"HighLevel omits parentId on the caller's own folders too",
	);
	assert.equal(
		isGhlListedChild({ id: "other", parentId: "someone-else" }, folder),
		false,
	);
	assert.equal(
		isGhlListedChild({ id: folder, parentId: null }, folder),
		false,
		"the folder is never a child of itself",
	);
	assert.equal(
		isGhlListedChild({ id: "leaked", parentId: null }, folder, true),
		false,
		"a search must not keep parentless rows — GHL ignores parentId once query is set",
	);
	assert.equal(isGhlListedChild({ id: "root-file", parentId: null }, ""), true);
	assert.equal(isGhlListedChild({ id: "nested", parentId: "sub" }, ""), false);
});

test("My Files browse stays inside the caller's folder tree", () => {
	// The route lists through the My Files store; HighLevel's is integrations/highlevel/my-files.ts.
	const routeOnly = readFileSync("integrations/highlevel/routes/media/browse-shared.ts", "utf8");
	assert.match(routeOnly, /\(await myFilesStoreFor\(userId\)\)\.myFiles\.list\(userId/);
	const route = routeOnly + readFileSync("integrations/highlevel/my-files.ts", "utf8");
	assert.match(
		route,
		/folderInTreeThroughIndex/,
		"a parent_id is checked against the caller's root before listing",
	);
	const check = readFileSync("integrations/highlevel/folder-index.ts", "utf8");
	assert.match(check, /deps\.live \?\? isFolderInGhlTree/, "and only HighLevel can say a folder is not theirs");
	assert.match(
		route,
		/listPipelineLibraryFiles/,
		"files selected on a pipeline this person belongs to are listed with their own files",
	);
	assert.match(
		route,
		/listSharedUserFolderCopies/,
		"files that landed in a duplicate of this user's folder are still listed",
	);
	assert.doesNotMatch(
		route,
		/listGhlFolderChildren\(\{[\s\S]*?\bquery\b/,
		"and the shared location never forwards a GHL query (it ignores parentId)",
	);
	const tree = readFileSync(
		"packages/actioneditor-editor/editor/LibraryImageTree.tsx",
		"utf8",
	);
	assert.match(tree, /listAccessibleAvatars|role === "owner"/);
	assert.match(tree, /role === "user"/);
});

test("My Files opens the folder named with the user id", () => {
	const userId = "11111111-1111-4111-8111-111111111111";
	assert.equal(sharedUserFolderRank(userId, userId), 0);
	assert.equal(sharedUserFolderRank(`${userId} (0)`, userId), 1);
	assert.equal(sharedUserFolderRank(`${userId} (2)`, userId), 3);
	assert.equal(sharedUserFolderRank("Course videos", userId), null);
	assert.equal(sharedUserFolderRank("campaigns", userId), null);
	assert.equal(
		sharedUserFolderRank("22222222-2222-4222-8222-222222222222", userId),
		null,
	);
	const storage = readFileSync("integrations/highlevel/shared-storage.ts", "utf8");
	assert.match(
		storage,
		/pickSharedUserFolder/,
		"the shared location resolves the folder by the user id, not only the cached id",
	);
});

test("browse routes walk every HighLevel page instead of the first hundred", () => {
	for (const file of [
		"integrations/highlevel/my-files.ts",
		"integrations/highlevel/routes/media/browse.ts",
		// lib/mcp/provider-list.ts lists through HighLevel's own listHighLevelFolder (stage 6).
		"integrations/highlevel/browse.ts",
	]) {
		assert.match(
			readFileSync(file, "utf8"),
			/listGhlFolderChildren|listFolderThroughIndex/,
			`${file} uses the paginated listing`,
		);
	}
	assert.match(
		readFileSync("integrations/highlevel/folder-index.ts", "utf8"),
		/deps\.list \?\? listGhlFolderChildren/,
		"the listing behind the index is the paginated one",
	);
});

test("a skipped kind still has an error field so tsc accepts folders.error", () => {
	const src = readFileSync("integrations/highlevel/media-list.ts", "utf8");
	assert.match(
		src,
		/emptyKind: \{ items: GhlListedItem\[\]; error\?: string; capped\?: boolean \}/,
	);
});

test("folder browsers walk every page so a subfolder can show more than 100 files", () => {
	for (const file of [
		"packages/actioneditor-editor/editor/library-source-browse.ts",
		"packages/actioneditor-editor/editor/LibraryFilePicker.tsx",
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
		"packages/actioneditor-editor/editor/CloudSourcesSection.tsx",
		"packages/actioneditor-editor/services/mcp-relay-handlers.ts",
	]) {
		assert.match(
			readFileSync(file, "utf8"),
			/fetchAllBrowsePages/,
			`${file} must not stop at the first hundred files`,
		);
	}
});

test("fetchAllBrowsePages concatenates pages past the first hundred", async () => {
	const { fetchAllBrowsePages } = await import("../lib/util/browse-all-pages");
	const orig = globalThis.fetch;
	const calls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		calls.push(url);
		const offset = Number(new URL(url).searchParams.get("offset") || 0);
		const items =
			offset === 0
				? Array.from({ length: 100 }, (_, i) => ({ id: `a${i}` }))
				: Array.from({ length: 25 }, (_, i) => ({ id: `b${i}` }));
		return new Response(
			JSON.stringify({
				items,
				has_more: offset === 0,
				total: 125,
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	}) as typeof fetch;
	try {
		const { items } = await fetchAllBrowsePages(
			(offset, limit) =>
				`https://example.test/browse?offset=${offset}&limit=${limit}`,
		);
		assert.equal(items.length, 125);
		assert.equal(calls.length, 2);
	} finally {
		globalThis.fetch = orig;
	}
});
