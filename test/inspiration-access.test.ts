import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import {
	InspirationAccessError,
	assertInspirationAccess,
	canEditInspirationLibrary,
	canShareInspirationLibrary,
	getInspirationMembership,
	inspirationRoleSatisfies,
} from "../lib/inspiration/access";
import { addAccountToLibrary, addVideoToLibrary, removeLibraryItem } from "../lib/inspiration/libraries";
import { classifyInspirationEmbed } from "../lib/inspiration/embed-link";
import { classifyMediaLink } from "../lib/mcp/classify-media-link";

test("owner and editor can edit; viewer cannot; only owner shares", () => {
	assert.equal(inspirationRoleSatisfies("owner", "editor"), true);
	assert.equal(inspirationRoleSatisfies("editor", "editor"), true);
	assert.equal(inspirationRoleSatisfies("viewer", "editor"), false);
	assert.equal(canEditInspirationLibrary("viewer"), false);
	assert.equal(canEditInspirationLibrary("editor"), true);
	assert.equal(canShareInspirationLibrary("editor"), false);
	assert.equal(canShareInspirationLibrary("owner"), true);
});

type Row = Record<string, unknown>;

function makeBuilder(rows: Row[], table: string, touched: string[]) {
	let filtered = rows.slice();
	const builder: Record<string, unknown> = {};
	const ret = (): typeof builder => builder;
	builder.select = (_cols?: string) => {
		touched.push(`${table}:select`);
		return builder;
	};
	builder.eq = (col: string, val: unknown) => {
		filtered = filtered.filter((r) => r[col] === val);
		return builder;
	};
	builder.is = ret;
	builder.order = ret;
	builder.limit = ret;
	builder.maybeSingle = async () => ({ data: filtered[0] ?? null, error: null });
	builder.single = async () => ({ data: filtered[0] ?? null, error: null });
	builder.upsert = () => {
		touched.push(`${table}:upsert`);
		return builder;
	};
	builder.update = () => {
		touched.push(`${table}:update`);
		return builder;
	};
	builder.delete = () => {
		touched.push(`${table}:delete`);
		return builder;
	};
	builder.insert = async () => {
		touched.push(`${table}:insert`);
		return { data: { id: "new" }, error: null };
	};
	return builder;
}

function makeSupabase(state: Record<string, { rows: Row[] }>, touched: string[] = []) {
	return {
		from(table: string) {
			touched.push(table);
			const t = state[table];
			if (!t) throw new Error(`Unknown table ${table}`);
			return makeBuilder(t.rows, table, touched);
		},
	} as unknown as Parameters<typeof getInspirationMembership>[0];
}

const LIBRARY_ID = "aaaaaaaa-0000-0000-0000-000000000001";
const OWNER_ID = "11111111-1111-1111-1111-111111111111";
const EDITOR_ID = "22222222-2222-2222-2222-222222222222";
const VIEWER_ID = "33333333-3333-3333-3333-333333333333";
const STRANGER_ID = "44444444-4444-4444-4444-444444444444";

const libraryRow = {
	id: LIBRARY_ID,
	user_id: OWNER_ID,
	name: "Fitness",
	experience_id: null,
	created_at: "2026-09-01T00:00:00Z",
	updated_at: "2026-09-01T00:00:00Z",
};

function supabase(touched: string[] = []) {
	return makeSupabase(
		{
			inspiration_libraries: { rows: [libraryRow] },
			inspiration_library_shares: {
				rows: [
					{ library_id: LIBRARY_ID, user_id: EDITOR_ID, role: "editor" },
					{ library_id: LIBRARY_ID, user_id: VIEWER_ID, role: "viewer" },
				],
			},
			inspiration_library_items: { rows: [] },
			viral_references: { rows: [] },
			inspiration_library_invites: { rows: [] },
			users: { rows: [] },
		},
		touched,
	);
}

test("membership: owner, editor, viewer, stranger", async () => {
	const db = supabase();
	assert.equal((await getInspirationMembership(db, LIBRARY_ID, OWNER_ID))?.role, "owner");
	assert.equal((await getInspirationMembership(db, LIBRARY_ID, EDITOR_ID))?.role, "editor");
	assert.equal((await getInspirationMembership(db, LIBRARY_ID, VIEWER_ID))?.role, "viewer");
	assert.equal(await getInspirationMembership(db, LIBRARY_ID, STRANGER_ID), null);
});

test("viewer cannot mutate; editor can add/remove; stranger is 404", async () => {
	const db = supabase();
	await assertInspirationAccess(db, LIBRARY_ID, OWNER_ID, "owner");
	await assertInspirationAccess(db, LIBRARY_ID, EDITOR_ID, "editor");
	await assert.rejects(
		() => assertInspirationAccess(db, LIBRARY_ID, VIEWER_ID, "editor"),
		(e: unknown) => e instanceof InspirationAccessError && e.status === 403,
	);
	await assert.rejects(
		() => assertInspirationAccess(db, LIBRARY_ID, STRANGER_ID, "viewer"),
		(e: unknown) => e instanceof InspirationAccessError && e.status === 404,
	);
});

test("library add of a YouTube URL does not write library_items", async () => {
	const touched: string[] = [];
	const db = supabase(touched);
	await addVideoToLibrary(db, {
		libraryId: LIBRARY_ID,
		userId: EDITOR_ID,
		url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
	});
	assert.ok(!touched.includes("library_items"));
	assert.ok(!touched.includes("campaign_media"));
	assert.ok(touched.includes("inspiration_library_items"));
});

test("editor can add/remove; viewer cannot add", async () => {
	const db = supabase();
	await addAccountToLibrary(db, {
		libraryId: LIBRARY_ID,
		userId: EDITOR_ID,
		handleOrUrl: "@fitness",
	});
	await removeLibraryItem(db, {
		libraryId: LIBRARY_ID,
		userId: EDITOR_ID,
		itemId: "item-1",
	});
	await assert.rejects(
		() =>
			addVideoToLibrary(db, {
				libraryId: LIBRARY_ID,
				userId: VIEWER_ID,
				url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
			}),
		(e: unknown) => e instanceof InspirationAccessError && e.status === 403,
	);
});

test("YouTube URL is embed-ok for libraries and still extractor-required for Sources", () => {
	const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
	const embed = classifyInspirationEmbed(url);
	assert.equal(embed.ok, true);
	if (embed.ok) {
		assert.equal(embed.platform, "youtube");
		assert.ok(embed.embedSrc.includes("youtube-nocookie.com"));
	}
	const source = classifyMediaLink(url);
	assert.equal(source.kind, "extractor-required");
});

test("the inspiration tables deny direct client access and hold no media", () => {
	for (const table of [
		"trend_topics",
		"viral_references",
		"viral_analyses",
		"viral_formats",
		"niche_pattern_cards",
		"inspiration_libraries",
		"inspiration_library_items",
		"inspiration_library_shares",
		"inspiration_library_invites",
	]) {
		const sql = schemaTableStatements(table);
		assert.ok(schemaHasRls(table), `row level security on ${table}`);
		assert.match(
			sql,
			new RegExp(`CREATE POLICY "${table}_deny_all" ON "public"\\."${table}" TO "anon", "authenticated" USING \\(false\\) WITH CHECK \\(false\\);`),
			`no deny-all policy for ${table}`,
		);
		assert.doesNotMatch(sql, /bytea/i);
		// Nothing here points into the media library.
		assert.doesNotMatch(sql, /REFERENCES "public"\."(library_items|project_media_items)"/);
	}
});

test("inspiration_list never advertises fetchUrl", () => {
	const src = readFileSync(join(process.cwd(), "lib/mcp/tools/inspiration.ts"), "utf8");
	assert.match(src, /name: "inspiration_list"/);
	assert.doesNotMatch(src, /fetchUrl/);
});
