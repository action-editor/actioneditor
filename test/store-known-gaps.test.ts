/**
 * Four loose ends of the per-account search store:
 *
 *   - "Make searchable by meaning" pressed on a file someone else already
 *     made searchable copies their records for the person; nothing is made
 *     again (lib/source/store/card-vectors-own.ts cardsToCopy, joinFileCards;
 *     the route and the tab's service);
 *   - the organization guard counts every account's own namespaces and knows
 *     production by its marker (scripts/store-baselines/org-guard.ts);
 *   - the old shared namespaces are removed only when asked, the marker
 *     first in production, and an account's namespaces never
 *     (scripts/delete-shared-namespaces.ts);
 *   - address pairs split before the twin rule are folded once, where the
 *     rule would have joined them (the migration).
 *
 * No network, no database.
 *
 *   pnpm exec tsx --test test/store-known-gaps.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { run as deleteShared } from "../scripts/delete-shared-namespaces";
import { checkOrganization, isLiveName, LIVE_ROWS_MAX, PRODUCTION_MARKER } from "../scripts/store-baselines/org-guard";
import { deleteNamespace, sharedNamespacesOf } from "../scripts/store-baselines/shared-namespaces";
import { addressKey, canonicalOfMany } from "../lib/source/identity";
import { storeAccountKey, withStoreAccount } from "../lib/source/store/account";
import { cardsToCopy, joinFileCards, ownCardsToEmbed, saveOwnCardVectors } from "../lib/source/store/card-vectors-own";
import { setHoldersReader } from "../lib/source/store/fan-out";
import { holdersOfAddress, joinHolders } from "../lib/source/store/holder-copy";
import { hold, holdersOf } from "../lib/source/store/holders";
import type { CardRecord } from "../lib/source/store/records/types";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { EMBED_CARDS_MODEL, packVector } from "../lib/text-embed/cards-job";
import { MEANING_DIM } from "../lib/text-embed/shared/multilingual";
import { fakeTables } from "./helpers/fake-tables";
import { identityDb } from "./helpers/identity-db";
import { ADDRESS, fixtureRecords } from "./helpers/source-store-fixture";
import { textStore } from "./helpers/text-store";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const ENV = { TURBOPUFFER_API_KEY: "test-key" };
type Rec = Record<string, unknown>;

function unit(i: number): Float32Array {
	const v = new Float32Array(MEANING_DIM);
	v[i % MEANING_DIM] = 1;
	return v;
}

test("a press on a file someone else made searchable copies their cards and vectors; nothing is made again", async () => {
	const fake = textStore();
	const identity = identityDb();
	const tables = fakeTables({ source_store_holders: [] });
	const ids = identity.db as unknown as { rpc: (fn: string, args: Rec) => unknown; from: (table: string) => unknown };
	const db = {
		rpc: (fn: string, args: Rec) => ids.rpc(fn, args),
		from: (table: string) => (table === "source_file_aliases" ? ids.from(table) : tables.client.from(table)),
	} as unknown as SupabaseClient;
	const o = { env: ENV, fetch: fake.fetch };
	setHoldersReader((file, joining) => (joining ? joinHolders(db, file, o) : holdersOfAddress(db, file)));
	try {
		const ref = (await canonicalOfMany(db, [ADDRESS], { create: true })).get(addressKey(ADDRESS));
		assert.ok(ref);
		const { records } = await fixtureRecords(ref.canonicalId);
		const cards = records.filter((r): r is CardRecord => r.kind === "card").slice(0, 20);

		// Ana indexes the file and makes it searchable: her namespaces hold the cards and a vector for each.
		await withStoreAccount("ana", async () => {
			await hold(db, "ana", ref.canonicalId);
			await turbopufferStore(o).putRecords(cards);
			for (;;) {
				const ask = await ownCardsToEmbed(db, ADDRESS, o);
				if (!ask.texts.length) break;
				const saved = await saveOwnCardVectors(db, ADDRESS, { model: EMBED_CARDS_MODEL, vectors: ask.texts.map((t, i) => ({ id: t.id, textHash: t.textHash, vector: packVector(unit(i)) })) }, o);
				assert.equal(saved.refused, 0);
			}
			assert.equal((await ownCardsToEmbed(db, ADDRESS, o)).waiting, 0);
		});
		assert.equal(await cardsToCopy(db, ADDRESS, "ana", o), 0, "nobody else holds it: nothing to copy");

		// Ben reaches the file too. His namespaces hold nothing of it, and hers do.
		const before = await withStoreAccount("ben", () => ownCardsToEmbed(db, ADDRESS, o));
		assert.equal(before.cards, 0);
		const withWords = (await withStoreAccount("ana", () => ownCardsToEmbed(db, ADDRESS, o))).cards;
		assert.ok(withWords > 0);
		assert.equal(await cardsToCopy(db, ADDRESS, "ben", o), withWords);
		assert.equal(await cardsToCopy(db, { provider: "HighLevel", fileId: "nobody-named-this" }, "ben", o), 0);

		// The press: he holds it from now on, with her cards and vectors. Nothing waits for a vector.
		const writes = fake.requests.length;
		// The text records are written from the file's rows, for whoever the work is done for (write.ts; here, the cards put as they are).
		let wrote = 0;
		const writeRecords = async () => {
			wrote += 1;
			await turbopufferStore(o).putRecords(cards);
		};
		// A copy that brings no cards says so, and the press can be tried again.
		await assert.rejects(withStoreAccount("ben", () => joinFileCards(db, ADDRESS, { ...o, writeRecords: async () => {} })), /could not be copied yet/);
		assert.equal(await cardsToCopy(db, ADDRESS, "ben", o), withWords, "still offered");
		const after = await withStoreAccount("ben", () => joinFileCards(db, ADDRESS, { ...o, writeRecords }));
		assert.equal(wrote, 1);
		assert.equal(after.cards, withWords);
		assert.equal(after.waiting, 0);
		assert.deepEqual(after.texts, []);
		assert.deepEqual((await holdersOf(db, ref.canonicalId)).sort(), [storeAccountKey("ana"), storeAccountKey("ben")].sort());
		assert.ok(fake.requests.slice(writes).some((r) => r.namespace.startsWith(`a${storeAccountKey("ben")}-`) && Array.isArray(r.body.upsert_rows)));
		// The route offers the copy only to someone with none of the file's cards: he has them now.
		assert.equal((await withStoreAccount("ben", () => ownCardsToEmbed(db, ADDRESS, o))).cards, withWords);
		// Hers are as they were.
		assert.equal((await withStoreAccount("ana", () => ownCardsToEmbed(db, ADDRESS, o))).waiting, 0);
	} finally {
		setHoldersReader(null);
	}
});

test("the route offers the copy and takes the press; the tab joins once and counts what came with a vector", () => {
	const route = read("app/api/cards/vectors/route.ts");
	const get = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
	const post = route.slice(route.indexOf("export async function POST"));
	assert.match(get, /own\.cards === 0 \? await cardsToCopy\(supabase, \{ provider: at\.provider, fileId: at\.fileId \}, userId\) : 0/);
	assert.match(get, /texts: \[\], cards: copy, waiting: copy, copy: true/);
	// The press is checked like a save: signed in, allowed to write, the file reachable.
	assert.ok(post.indexOf("assertFileReachable(supabase, userId") < post.indexOf("body.join === true"));
	assert.ok(post.indexOf('place === "browser"') < post.indexOf("body.join === true"));
	assert.ok(post.indexOf("body.join === true") < post.indexOf("saveOwnCardVectors(supabase"));
	const tab = read("packages/actioneditor-editor/services/cards-meaning.ts");
	const make = tab.slice(tab.indexOf("export async function makeFileMeaning"));
	assert.match(make, /if \(next\.copy\) \{\s+if \(joined\) return/);
	assert.match(make, /next = await join\(file, signal\);/);
	assert.match(make, /stored \+= Math\.max\(0, next\.cards - next\.waiting\)/);
	assert.match(tab, /join: true \}\)/);
});

// ── The organization guard and the old shared namespaces ─────────────────────

const KEY = "tpuf_test_not_a_real_key";
const ACCOUNT = `a${"0123456789abcdef01234567"}`;

/** An organization in memory: namespace → rows. Answers the list, a size, a write and a delete. */
function org(spaces: Record<string, number>, opts: { hideMarker?: boolean } = {}) {
	const held = new Map(Object.entries(spaces));
	const calls: string[] = [];
	const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
		assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
		const u = new URL(url);
		const method = init.method ?? "GET";
		const meta = /\/v1\/namespaces\/([^/]+)\/metadata$/.exec(u.pathname);
		if (meta) return held.has(meta[1]) ? Response.json({ approx_row_count: held.get(meta[1]), approx_logical_bytes: 2_000_000 }) : new Response("{}", { status: 404 });
		if (u.pathname === "/v1/namespaces") return Response.json({ namespaces: [...held.keys()].filter((id) => !(opts.hideMarker && id === PRODUCTION_MARKER)).map((id) => ({ id })), next_cursor: null });
		const one = /\/v2\/namespaces\/([^/]+)$/.exec(u.pathname);
		assert.ok(one, url);
		calls.push(`${method} ${one[1]}`);
		if (method === "DELETE") return held.delete(one[1]) ? Response.json({}) : new Response("{}", { status: 404 });
		held.set(one[1], 1);
		return Response.json({});
	};
	return { held, calls, io: { env: { TURBOPUFFER_API_KEY: KEY }, fetch: fetchFn, log: () => {} } };
}

test("the guard counts every account's own namespaces, and the marker alone says production", async () => {
	assert.ok(isLiveName("source-text-v1"));
	assert.ok(isLiveName(`${ACCOUNT}-source-card-v2`));
	assert.ok(!isLiveName(`${ACCOUNT}-rebuild-text`));
	assert.ok(!isLiveName("trial-source-text-v1"));
	// The shared namespaces are gone and the rows are in accounts' own: still production's.
	const moved = org({ [`${ACCOUNT}-source-text-v1`]: LIVE_ROWS_MAX, [`a${"f".repeat(24)}-source-look-clip-v1`]: 1 });
	assert.equal((await checkOrganization(moved.io)).org, "production");
	// A few rows in accounts and no marker: not production's.
	assert.equal((await checkOrganization(org({ [`${ACCOUNT}-source-text-v1`]: 12, "source-text-v1": 3 }).io)).org, "dev");
	// The marker settles it with no namespace sized.
	const marked = await checkOrganization(org({ [PRODUCTION_MARKER]: 1 }).io);
	assert.equal(marked.org, "production");
	assert.ok(!JSON.stringify(marked).includes(KEY));
});

test("the old shared namespaces go only when asked; in production the marker is written first; an account's are never touched", async () => {
	const mine = `${ACCOUNT}-source-text-v1`;
	assert.deepEqual(sharedNamespacesOf([mine, "source-card-v2", "source-text-v1", "rebuild-1-text"]), ["source-text-v1", "source-card-v2"]);
	await assert.rejects(deleteNamespace(mine, org({ [mine]: 5 }).io), /not one of the old shared namespaces/);
	await assert.rejects(deleteNamespace(PRODUCTION_MARKER, org({}).io), /not one of/);

	// No --yes: a list, nothing sent.
	const dry = org({ "source-text-v1": 9, [mine]: 5 });
	const listed = await deleteShared({ yes: false, production: false }, dry.io);
	assert.deepEqual(listed.found.map((f) => f.name), ["source-text-v1"]);
	assert.deepEqual(dry.calls, []);

	// A test organization: deleted, no marker.
	const dev = org({ "source-text-v1": 9, "source-look-clip-v1": 4, [mine]: 5 });
	const gone = await deleteShared({ yes: true, production: false }, dev.io);
	assert.deepEqual(gone.deleted.sort(), ["source-look-clip-v1", "source-text-v1"]);
	assert.deepEqual([...dev.held.keys()], [mine]);
	assert.equal(gone.marked, false);
	assert.equal((await deleteShared({ yes: true, production: true }, org({ "source-text-v1": 9 }).io)).refused, "--production was passed and this key's organization is not production's");

	// Production: refused without --production; with it, marked first, then deleted, and still production's afterwards.
	const prod = org({ "source-text-v1": 200_000, "source-card-v2": 50_000, [mine]: 5 });
	const held = await deleteShared({ yes: true, production: false }, prod.io);
	assert.match(String(held.refused), /pass --production too/);
	assert.deepEqual(prod.calls, []);
	const done = await deleteShared({ yes: true, production: true }, prod.io);
	assert.equal(done.marked, true);
	assert.deepEqual(prod.calls, [`POST ${PRODUCTION_MARKER}`, "DELETE source-text-v1", "DELETE source-card-v2"]);
	assert.deepEqual([...prod.held.keys()].sort(), [mine, PRODUCTION_MARKER].sort());
	assert.equal((await checkOrganization(prod.io)).org, "production");
	assert.equal((await deleteShared({ yes: true, production: true }, prod.io)).found.length, 0);

	// A marker that does not show up after its write: nothing is deleted.
	const blind = org({ "source-text-v1": 200_000 }, { hideMarker: true });
	const kept = await deleteShared({ yes: true, production: true }, blind.io);
	assert.match(String(kept.refused), /not listed after writing it/);
	assert.ok(blind.held.has("source-text-v1"));
});

test("split address pairs are folded once, only where the twin rule would have joined them", () => {
	const sql = read("supabase/migrations/20261223100000_source_file_fold_twins.sql");
	assert.match(sql, /case a\.provider when 'HighLevel' then 'SharedStorage' else 'HighLevel' end/);
	assert.match(sql, /a\.canonical_id <> t\.canonical_id/);
	// Only a side with nothing made from it, that is its file's only address and no part of a split.
	assert.match(sql, /and not public\.source_file_has_derived\(a\.canonical_id\)/);
	assert.match(sql, /where x\.canonical_id = a\.canonical_id\s+and not \(x\.provider = a\.provider and x\.provider_file_id = a\.provider_file_id\)/);
	assert.match(sql, /f\.canonical_id = a\.canonical_id and f\.split_from is not null/);
	// One direction a pair: never both sides at once.
	assert.match(sql, /and \(a\.provider = 'SharedStorage' or public\.source_file_has_derived\(t\.canonical_id\)\)/);
	// The holders move before the empty file goes; nothing made is deleted.
	assert.ok(sql.indexOf("insert into public.source_store_holders") < sql.indexOf("delete from public.source_files"));
	assert.ok(!/delete from public\.(?!source_files\b)/.test(sql));
	assert.ok(!/create (or replace )?(function|trigger)/i.test(sql), "it runs once and leaves nothing behind that repeats it");
});
