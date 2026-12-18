/**
 * Owner vs sharee vs delete, plus the deny-all policy on every table.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeAvatarSourceImages, parseMediaRefs } from "../lib/avatar/types";
import {
	AvatarAccessError,
	assertAvatarAccess,
	avatarRoleSatisfies,
	getAvatarMembership,
	mapAvatarRow,
	optionalNullableText,
	publicAvatar,
} from "../lib/avatar/access";
import { objectRoleSatisfies } from "../lib/object/access";
import { schemaColumn, schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";

test("owner can use and delete; sharee can use but not delete", () => {
	assert.equal(avatarRoleSatisfies("owner", "user"), true);
	assert.equal(avatarRoleSatisfies("owner", "owner"), true);
	assert.equal(avatarRoleSatisfies("user", "user"), true);
	assert.equal(avatarRoleSatisfies("user", "owner"), false);
	assert.equal(objectRoleSatisfies("user", "owner"), false);
	assert.equal(objectRoleSatisfies("owner", "owner"), true);
});

type Row = Record<string, unknown>;

function makeBuilder(rows: Row[]) {
	let filtered = rows.slice();
	const builder: Record<string, unknown> = {};
	const ret = (): typeof builder => builder;
	builder.select = ret;
	builder.eq = (col: string, val: unknown) => {
		filtered = filtered.filter((r) => r[col] === val);
		return builder;
	};
	builder.maybeSingle = async () => ({ data: filtered[0] ?? null, error: null });
	return builder;
}

function makeSupabase(state: Record<string, { rows: Row[] }>) {
	return {
		from(table: string) {
			const t = state[table];
			if (!t) throw new Error(`Unknown table ${table}`);
			return makeBuilder(t.rows);
		},
	} as unknown as Parameters<typeof getAvatarMembership>[0];
}

const AVATAR_ID = "aaaaaaaa-0000-0000-0000-000000000001";
const OWNER_ID = "11111111-1111-1111-1111-111111111111";
const SHAREE_ID = "22222222-2222-2222-2222-222222222222";
const STRANGER_ID = "33333333-3333-3333-3333-333333333333";

const avatarRow = {
	id: AVATAR_ID,
	user_id: OWNER_ID,
	name: "Ada",
	subject_kind: "ai",
	source_images: [],
	generation_prompts: [],
	platforms: [],
	voice_id: null,
	voice_sample_urls: [],
	model_url: null,
	created_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
};

function supabase() {
	return makeSupabase({
		user_avatars: { rows: [avatarRow] },
		avatar_shares: {
			rows: [{ avatar_id: AVATAR_ID, user_id: SHAREE_ID, role: "user" }],
		},
	});
}

test("membership: owner, sharee, stranger", async () => {
	const db = supabase();
	const owner = await getAvatarMembership(db, AVATAR_ID, OWNER_ID);
	assert.equal(owner?.role, "owner");
	const sharee = await getAvatarMembership(db, AVATAR_ID, SHAREE_ID);
	assert.equal(sharee?.role, "user");
	assert.equal(await getAvatarMembership(db, AVATAR_ID, STRANGER_ID), null);
});

test("delete requires owner; sharee may use", async () => {
	const db = supabase();
	await assertAvatarAccess(db, AVATAR_ID, OWNER_ID, "owner");
	await assertAvatarAccess(db, AVATAR_ID, SHAREE_ID, "user");
	await assert.rejects(
		() => assertAvatarAccess(db, AVATAR_ID, SHAREE_ID, "owner"),
		(e: unknown) => e instanceof AvatarAccessError && e.status === 403,
	);
	await assert.rejects(
		() => assertAvatarAccess(db, AVATAR_ID, STRANGER_ID, "user"),
		(e: unknown) => e instanceof AvatarAccessError && e.status === 404,
	);
});

test("interests and bio round-trip; omitted columns stay null", () => {
	const mapped = mapAvatarRow({
		...avatarRow,
		interests: "  pickleball, hiking  ",
		bio: "",
	});
	assert.equal(mapped.interests, "pickleball, hiking");
	assert.equal(mapped.bio, null);
	const pub = publicAvatar({ ...mapped, shared: false, role: "owner", clips: [] });
	assert.equal(pub.interests, "pickleball, hiking");
	assert.equal(pub.bio, null);
	const bare = mapAvatarRow(avatarRow);
	assert.equal(bare.interests, null);
	assert.equal(bare.bio, null);
	assert.equal(optionalNullableText(undefined), undefined);
	assert.equal(optionalNullableText("  "), null);
	assert.equal(optionalNullableText("café mornings"), "café mornings");
});

test("look tags survive a stale save and lowercase colors", () => {
	const stored = [
		{
			url: "https://cdn/still.jpg",
			kind: "photo",
			top: "t-shirt",
			topColor: "Green",
			build: 80,
			pinned: true,
			inspectedAt: "2026-09-21T12:00:00Z",
			contentHash: "abc",
			duplicateOf: undefined,
		},
	];
	const parsed = parseMediaRefs(stored);
	assert.equal(parsed[0]?.topColor, "green");
	assert.equal(parsed[0]?.kind, "photo");
	assert.equal(parsed[0]?.build, 80);
	const merged = mergeAvatarSourceImages(stored, [
		{ url: "https://cdn/still.jpg", name: "street" },
	]);
	assert.equal(merged[0]?.name, "street");
	assert.equal(merged[0]?.top, "t-shirt");
	assert.equal(merged[0]?.topColor, "green");
	assert.equal(merged[0]?.inspectedAt, "2026-09-21T12:00:00Z");
	assert.equal(merged[0]?.pinned, true);
	assert.equal(merged[0]?.contentHash, "abc");
	const updated = mergeAvatarSourceImages(stored, [
		{ url: "https://cdn/still.jpg", topColor: "Purple", pinned: false, build: 140 },
	]);
	assert.equal(updated[0]?.topColor, "purple");
	assert.equal(updated[0]?.top, "t-shirt");
	assert.equal(updated[0]?.pinned, false);
	assert.equal(updated[0]?.build, 100);
	const unhidden = mergeAvatarSourceImages(
		[{ url: "https://cdn/copy.jpg", duplicateOf: "https://cdn/still.jpg" }],
		[{ url: "https://cdn/copy.jpg", duplicateOf: "" }],
	);
	assert.equal(unhidden[0]?.duplicateOf, undefined);
	const withMesh = mergeAvatarSourceImages(
		[
			{ url: "https://cdn/still.jpg", kind: "photo" },
			{
				url: "https://cdn/a.glb",
				kind: "model",
				editedFrom: ["https://cdn/still.jpg"],
			},
		],
		[{ url: "https://cdn/still.jpg", name: "street" }],
	);
	assert.equal(withMesh.length, 2);
	assert.equal(withMesh[1]?.url, "https://cdn/a.glb");
	assert.deepEqual(withMesh[1]?.editedFrom, ["https://cdn/still.jpg"]);
	const replaced = mergeAvatarSourceImages(withMesh, [
		{ url: "https://cdn/still.jpg" },
		{ url: "https://cdn/b.glb", kind: "model", editedFrom: ["https://cdn/still.jpg"] },
	]);
	assert.equal(replaced.some((row) => row.url === "https://cdn/a.glb"), false);
	assert.equal(replaced.some((row) => row.url === "https://cdn/b.glb"), true);
});

test("interests and bio are nullable text columns", () => {
	assert.equal(schemaColumn("user_avatars", "interests"), '"interests" "text"');
	assert.equal(schemaColumn("user_avatars", "bio"), '"bio" "text"');
});

test("every avatar and object table has row level security and a deny-all policy", () => {
	for (const table of [
		"user_avatars",
		"avatar_shares",
		"avatar_invites",
		"user_objects",
		"object_shares",
		"object_invites",
		"avatar_clips",
		"avatar_content_posts",
		"avatar_generations",
		"avatar_generation_segments",
	]) {
		assert.ok(schemaHasRls(table), `no row level security on ${table}`);
		assert.ok(
			schemaTableStatements(table).includes(
				`CREATE POLICY "${table}_deny_all" ON "public"."${table}" TO "anon", "authenticated" USING (false) WITH CHECK (false);`,
			),
			`no deny-all policy for ${table}`,
		);
	}
});
