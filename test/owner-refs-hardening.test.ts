/**
 * Ids and paths a collaborator types must resolve to what the owner may hand
 * out. A Set's walker and placements name 3D models that a public tour serves
 * with no sign-in; a Product Lab item names a file the pack reads and signs
 * with the service role on the offer owner's behalf.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveOfferFileUrl } from "../lib/product-lab/resolve-file";
import { SetAccessError } from "../lib/sets/access";
import { assertModelRefsUsable, setMayServeModel } from "../lib/sets/model-refs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const MATE = "33333333-3333-4333-8333-333333333333";

type Row = Record<string, unknown>;

/** Enough of a Supabase client for eq/limit/maybeSingle reads, and a record of what was signed. */
function fakeDb(tables: Record<string, Row[]>) {
	const signed: string[] = [];
	const db = {
		from(table: string) {
			const filters: Array<[string, unknown]> = [];
			const q = {
				select: () => q,
				eq: (col: string, val: unknown) => {
					filters.push([col, val]);
					return q;
				},
				or: () => {
					throw new Error("no filter strings built from input");
				},
				// Awaited as a list, or narrowed to one row.
				limit: () => Object.assign(Promise.resolve({ data: q.rows(), error: null }), { maybeSingle: q.maybeSingle }),
				rows: () => (tables[table] ?? []).filter((r) => filters.every(([c, v]) => r[c] === v)),
				maybeSingle: async () => ({ data: q.rows()[0] ?? null, error: null }),
			};
			return q;
		},
		storage: {
			from: (bucket: string) => ({
				createSignedUrl: async (path: string) => {
					signed.push(`${bucket}/${path}`);
					return { data: { signedUrl: `https://signed.test/${bucket}/${path}` }, error: null };
				},
			}),
		},
	};
	return { db: db as unknown as SupabaseClient, signed };
}

test("a set saves only models the saver may use", async () => {
	const { db } = fakeDb({
		user_avatars: [
			{ id: "av-mine", user_id: OWNER },
			{ id: "av-theirs", user_id: OTHER },
			{ id: "av-shared", user_id: OTHER },
		],
		avatar_shares: [{ avatar_id: "av-shared", user_id: OWNER, role: "user" }],
		user_objects: [{ id: "ob-theirs", user_id: OTHER }],
	});
	await assertModelRefsUsable(db, OWNER, [
		{ kind: "avatar", refId: "av-mine" },
		{ kind: "avatar", refId: "av-shared" },
	]);
	for (const ref of [
		{ kind: "avatar" as const, refId: "av-theirs" },
		{ kind: "object" as const, refId: "ob-theirs" },
		{ kind: "avatar" as const, refId: "missing" },
	]) {
		await assert.rejects(assertModelRefsUsable(db, OWNER, [ref]), (e: unknown) => e instanceof SetAccessError && e.status === 403);
	}
	// A placement already in the set is not the next saver's to prove.
	await assertModelRefsUsable(db, OWNER, [{ kind: "object", refId: "ob-theirs" }], [{ kind: "object", refId: "ob-theirs" }]);
});

test("a public tour serves a model only when the owner or a collaborator may use it", async () => {
	const { db } = fakeDb({
		user_avatars: [
			{ id: "av-mate", user_id: MATE },
			{ id: "av-theirs", user_id: OTHER },
		],
		set_shares: [{ set_id: "set-1", user_id: MATE }],
	});
	const set = { id: "set-1", user_id: OWNER };
	assert.equal(await setMayServeModel(db, set, { kind: "avatar", refId: "av-mate" }), true);
	assert.equal(await setMayServeModel(db, set, { kind: "avatar", refId: "av-theirs" }), false);
});

test("the set routes check refs and keep owner-only fields from collaborators", () => {
	const patch = read("app/api/sets/[setId]/route.ts");
	assert.match(patch, /if \(owner && \(typeof body\.coverUrl === "string"/);
	assert.match(patch, /if \(owner && \(typeof body\.startRoomId === "string"/);
	assert.match(patch, /const roomsChange = owner && body\.rooms !== undefined;/);
	assert.match(patch, /roomsChange \? body\.rooms : m\.set\.rooms/, "a collaborator's rooms never reach the save");
	assert.match(patch, /assertModelRefsUsable\(supabase, userId, \[\{ kind: "avatar", refId: walker \}\]\)/);
	assert.match(patch, /assertModelRefsUsable\(supabase, userId, placementRefs\(graph\.placements\), placementRefs\(m\.set\.placements\)\)/);
	const create = read("app/api/sets/route.ts");
	assert.match(create, /await assertModelRefsUsable\(supabase, userId, \[/);
	assert.match(read("lib/sets/access.ts"), /const clean = parseSetGraph\(graph\.rooms, graph\.placements\);/, "every save re-parses the URLs");
});

const SUPA = "https://api.install.test";
const own = (bucket: string, path: string) => `${SUPA}/storage/v1/object/public/${bucket}/${path}`;

async function withSupabaseUrl<T>(fn: () => Promise<T>): Promise<T> {
	const before = process.env.PUBLIC_SUPABASE_URL;
	process.env.PUBLIC_SUPABASE_URL = SUPA;
	try {
		return await fn();
	} finally {
		if (before === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = before;
	}
}

test("a product-lab file ref resolves only to the offer owner's rows and paths", () =>
	withSupabaseUrl(async () => {
		const MF_MINE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const MF_THEIRS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const LI_THEIRS = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const { db, signed } = fakeDb({
			media_files: [
				{ id: MF_MINE, owner_id: OWNER, file_id: "ghl-1" },
				{ id: MF_THEIRS, owner_id: OTHER, file_id: "ghl-2" },
			],
			storage_objects: [
				{ user_id: OWNER, ghl_media_id: "ghl-1", url: "https://files.leadconnectorhq.com/file/1/a.pdf" },
				{ user_id: OTHER, ghl_media_id: "ghl-2", url: "https://files.leadconnectorhq.com/file/2/b.pdf" },
			],
			library_items: [{ id: LI_THEIRS, user_id: OTHER, url: "https://files.leadconnectorhq.com/file/3/c.pdf" }],
		});
		assert.equal(await resolveOfferFileUrl(db, OWNER, MF_MINE), "https://files.leadconnectorhq.com/file/1/a.pdf");
		assert.equal(await resolveOfferFileUrl(db, OWNER, MF_THEIRS), null, "another account's media_files row");
		assert.equal(await resolveOfferFileUrl(db, OWNER, LI_THEIRS), null, "another account's library row");
		assert.equal(await resolveOfferFileUrl(db, OWNER, "ghl-2"), null, "another account's ledger id");
		assert.equal(await resolveOfferFileUrl(db, OWNER, "ghl-1,url.neq.x"), null, "never spliced into a filter");

		// The private bucket is signed with the service role: only under the owner's prefix.
		assert.equal(
			await resolveOfferFileUrl(db, OWNER, own("post-media-private", `${OTHER}/secret.pdf`).replace("/public/", "/sign/")),
			null,
		);
		assert.equal(await resolveOfferFileUrl(db, OWNER, own("post-media-private", `${OWNER}/../${OTHER}/x.pdf`)), null);
		assert.equal(signed.length, 0);
		const mine = await resolveOfferFileUrl(db, OWNER, own("post-media-private", `${OWNER}/kit.pdf`));
		assert.equal(mine, `https://signed.test/post-media-private/${OWNER}/kit.pdf`);
		assert.deepEqual(signed, [`post-media-private/${OWNER}/kit.pdf`]);

		// Supabase-shaped paths on another host are not signed or read.
		assert.equal(await resolveOfferFileUrl(db, OWNER, `https://evil.test/storage/v1/object/sign/post-media-private/${OTHER}/a.pdf`), null);
		// A public address stays as it is; the pack reads it through the public-only reader.
		assert.equal(await resolveOfferFileUrl(db, OWNER, "https://example.test/guide.pdf"), "https://example.test/guide.pdf");
	}));

test("the item route refuses a ref that is not the owner's", () => {
	const route = read("app/api/product-lab/offers/[offerId]/items/[itemId]/route.ts");
	assert.match(route, /await resolveOfferFileUrl\(supabase, membership\.ownerId, trimmed\)/);
	assert.match(route, /status: 400/);
});
