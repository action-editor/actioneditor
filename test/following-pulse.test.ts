import assert from "node:assert/strict";
import { test } from "node:test";
import {
	accountDraftFromHandleOrUrl,
	accountProfileUrl,
	groupLibraryItems,
	pickDefaultLibraryId,
	resolvePlatformId,
	type LibraryItemLike,
	type PlatformRow,
} from "../lib/following/pulse";
import { addAccountToLibrary, addFollowingPersonToLibrary } from "../lib/inspiration/libraries";

const PLATFORMS: PlatformRow[] = [
	{ id: "plat-yt", name: "YouTube", slug: "youtube" },
	{ id: "plat-tt", name: "TikTok", slug: "tiktok" },
	{ id: "plat-x", name: "X", slug: "x" },
	{ id: "plat-ig", name: "Instagram", slug: "instagram" },
];

test("accountDraftFromHandleOrUrl classifies a TikTok URL and resolves platform_id", () => {
	const draft = accountDraftFromHandleOrUrl("https://www.tiktok.com/@jane", PLATFORMS);
	assert.equal(draft.ok, true);
	if (!draft.ok) return;
	assert.equal(draft.platform, "tiktok");
	assert.equal(draft.handle, "jane");
	assert.equal(draft.account.platform_id, "plat-tt");
	assert.equal(draft.account.url, "https://www.tiktok.com/@jane");
});

test("resolvePlatformId aliases twitter to x", () => {
	assert.equal(resolvePlatformId(PLATFORMS, "twitter"), "plat-x");
	assert.equal(resolvePlatformId(PLATFORMS, "x"), "plat-x");
	assert.equal(resolvePlatformId(PLATFORMS, "missing"), null);
});

test("accountProfileUrl builds a clickable Instagram link", () => {
	assert.equal(accountProfileUrl("instagram", "@jane"), "https://www.instagram.com/jane");
	assert.equal(accountProfileUrl("youtube", "jane"), "https://www.youtube.com/@jane");
});

test("pickDefaultLibraryId skips viewers and takes the first editable list", () => {
	assert.equal(pickDefaultLibraryId([]), null);
	assert.equal(
		pickDefaultLibraryId([
			{ id: "v", role: "viewer" },
			{ id: "e", role: "editor" },
		]),
		"e",
	);
});

test("groupLibraryItems keeps one card per following person", () => {
	const items: LibraryItemLike[] = [
		{
			id: "v1",
			kind: "video",
			canonical_url: "https://www.youtube.com/watch?v=abc",
			platform: "youtube",
			handle: null,
			thumbnail_url: null,
			notes: null,
		},
		{
			id: "a1",
			kind: "account",
			canonical_url: "https://www.tiktok.com/@jane",
			platform: "tiktok",
			handle: "jane",
			thumbnail_url: null,
			notes: "Jane Doe",
			following_id: "follow-1",
		},
		{
			id: "a2",
			kind: "account",
			canonical_url: "https://x.com/jane",
			platform: "x",
			handle: "jane",
			thumbnail_url: null,
			notes: "Jane Doe",
			following_id: "follow-1",
		},
		{
			id: "a3",
			kind: "account",
			canonical_url: "https://www.youtube.com/@solo",
			platform: "youtube",
			handle: "solo",
			thumbnail_url: null,
			notes: null,
			following_id: null,
		},
	];
	const grouped = groupLibraryItems(items);
	assert.equal(grouped.length, 3);
	assert.equal(grouped[0].type, "video");
	assert.equal(grouped[1].type, "person");
	if (grouped[1].type === "person") {
		assert.equal(grouped[1].name, "Jane Doe");
		assert.equal(grouped[1].accounts.length, 2);
	}
	assert.equal(grouped[2].type, "account");
});

const LIBRARY_ID = "aaaaaaaa-0000-0000-0000-000000000001";
const EDITOR_ID = "22222222-2222-2222-2222-222222222222";

function mockLibraryDb() {
	const upserts: Record<string, unknown>[] = [];
	const from = (table: string) => {
		const builder: Record<string, unknown> = {};
		const ret = () => builder;
		builder.select = ret;
		builder.eq = ret;
		builder.maybeSingle = async () => {
			if (table === "inspiration_libraries") {
				return {
					data: {
						id: LIBRARY_ID,
						user_id: EDITOR_ID,
						name: "Saved",
						experience_id: null,
						created_at: "",
						updated_at: "",
					},
					error: null,
				};
			}
			if (table === "inspiration_library_shares") {
				return { data: { library_id: LIBRARY_ID, user_id: EDITOR_ID, role: "editor" }, error: null };
			}
			return { data: upserts[upserts.length - 1] ?? { id: "item" }, error: null };
		};
		builder.single = builder.maybeSingle;
		builder.upsert = (row: Record<string, unknown>) => {
			upserts.push(row);
			return builder;
		};
		return builder;
	};
	return { client: { from } as never, upserts };
}

test("addFollowingPersonToLibrary denormalizes the person name onto each account item", async () => {
	const { client, upserts } = mockLibraryDb();
	await addFollowingPersonToLibrary(client, {
		libraryId: LIBRARY_ID,
		userId: EDITOR_ID,
		followingId: "follow-1",
		displayName: "Jane Doe",
		accounts: [
			{ handle: "jane", url: "https://www.tiktok.com/@jane", platform: "tiktok" },
			{ handle: "jane", url: "https://x.com/jane", platform: "x" },
		],
	});
	assert.equal(upserts.length, 2);
	assert.equal(upserts[0].notes, "Jane Doe");
	assert.equal(upserts[0].following_id, "follow-1");
	assert.equal(upserts[0].platform, "tiktok");
	assert.equal(upserts[1].platform, "x");
	assert.equal(upserts[1].notes, "Jane Doe");
});

test("addAccountToLibrary stores notes when adding a lone profile", async () => {
	const { client, upserts } = mockLibraryDb();
	await addAccountToLibrary(client, {
		libraryId: LIBRARY_ID,
		userId: EDITOR_ID,
		handleOrUrl: "https://www.instagram.com/solo",
		notes: "Solo",
	});
	assert.equal(upserts[0].notes, "Solo");
	assert.equal(upserts[0].platform, "instagram");
	assert.equal(upserts[0].handle, "solo");
});
