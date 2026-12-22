/**
 * Three fixes from the cards search test report, and the copy of
 * browser-kept vectors in a person's own storage:
 *  - one file, two addresses (lib/cards/search-address.ts and the
 *    source_file_ids migration);
 *  - short cards under the floor, offered to the Director as possible matches;
 *  - the search box never asks to download the look model;
 *  - lib/cards/vector-copy.ts and vector-copies.ts.
 * No network, no database.
 *
 *   pnpm exec tsx --test test/cards-search-fixes.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MEANING_POSSIBLE_MAX, MEANING_POSSIBLE_PREFIX, type MeaningBlock, pickMeaningHits, possibleMeaningSnippet } from "../lib/cards/meaning";
import { searchAddressIn, searchAddressOf, twinAddress } from "../lib/cards/search-address";
import { listVectorCopies, loadVectorCopy, saveVectorCopy, VECTOR_COPIES, type VectorCopyDeps } from "../lib/cards/vector-copies";
import { blockOfVectorCopy, packVectorCopy, readVectorCopy, VECTOR_COPY_MAX_ROWS } from "../lib/cards/vector-copy";
import { reachableKeyOf } from "../lib/media/search/types";
import type { StorageWriter } from "../lib/storage/providers/writer";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// ── Possible matches ─────────────────────────────────────────────────────────

test("a search with a hit over the floor gives no possible matches", () => {
	const hits = pickMeaningHits([{ score: 0.41 }, { score: 0.24 }, { score: 0.33 }], { possible: true });
	assert.deepEqual(hits, [{ score: 0.41 }, { score: 0.33 }]);
});

test("with nothing over the floor, the best few of 0.20 and over come back marked possible, and only when asked", () => {
	const scored = [{ score: 0.24 }, { score: 0.19 }, { score: 0.21 }, { score: 0.29 }, { score: 0.22 }, { score: 0.2 }];
	assert.deepEqual(pickMeaningHits(scored), []);
	const hits = pickMeaningHits(scored, { possible: true });
	assert.equal(hits.length, MEANING_POSSIBLE_MAX);
	assert.deepEqual(hits.map((h) => h.score), [0.29, 0.24, 0.22, 0.21]);
	assert.ok(hits.every((h) => h.possible === true));
	assert.deepEqual(pickMeaningHits([{ score: 0.19 }], { possible: true }), []);
	assert.equal(pickMeaningHits(scored, { possible: true, limit: 2 }).length, 2);
});

test("a possible match says so in its line, and the search box does not ask for them", () => {
	assert.ok(possibleMeaningSnippet("the sale ends Friday").startsWith(MEANING_POSSIBLE_PREFIX));
	assert.match(read("lib/ai-director/run-mcp-tool.ts"), /possible: true/);
	assert.match(read("lib/ai-director/guest-tools.ts"), /possibleMeaning: true/);
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/SourceSearch.tsx"), /possible/i);
});

// ── The look model's download prompt ─────────────────────────────────────────

test("the search box searches quietly: the look model is used when it is here, never asked for", () => {
	assert.match(read("packages/actioneditor-editor/editor/SourceSearch.tsx"), /searchLocalLibrary\(query, \{ visual: true, quiet: true \}\)/);
	const src = read("packages/actioneditor-editor/services/local-vision.ts");
	// A quiet search with no model answers null before the prompt is reached.
	assert.match(src, /if \(opts\.quiet && !clipLoaded\(\)\)[\s\S]{0,200}downloadAllowed\(clipDownloadTarget\(\)\)[\s\S]{0,200}return null/);
});

// ── One file, two addresses ──────────────────────────────────────────────────

const reachOf = (keys: Array<[string, string]>, truncated = false) => ({
	keys: new Map(keys.map(([provider, fileId]) => [reachableKeyOf(provider, fileId), { provider, fileId }])) as never,
	truncated,
});

test("only a HighLevel library file has a second address", () => {
	assert.deepEqual(twinAddress({ provider: "SharedStorage", fileId: "m1" }), { provider: "HighLevel", fileId: "m1" });
	assert.deepEqual(twinAddress({ provider: "HighLevel", fileId: "m1" }), { provider: "SharedStorage", fileId: "m1" });
	assert.equal(twinAddress({ provider: "Dropbox", fileId: "m1" }), null);
});

test("work goes to the address the person's searches list", () => {
	const pressed = { provider: "SharedStorage", fileId: "m1" };
	assert.deepEqual(searchAddressIn(reachOf([["SharedStorage", "m1"]]), pressed), { ...pressed, inSearch: true, moved: false });
	// Listed under its other address: the work moves there.
	assert.deepEqual(searchAddressIn(reachOf([["HighLevel", "m1"]]), pressed), { provider: "HighLevel", fileId: "m1", inSearch: true, moved: true });
	// Under neither: stays, and the caller is told no search will find it.
	assert.deepEqual(searchAddressIn(reachOf([["HighLevel", "other"]]), pressed), { ...pressed, inSearch: false, moved: false });
	// A listing cut short does not know.
	assert.equal(searchAddressIn(reachOf([], true), pressed).inSearch, null);
});

test("a listing that fails leaves the address as given, not known to be searched", async () => {
	const at = await searchAddressOf({} as never, "ana", { provider: "HighLevel", fileId: "m1" }, {
		reach: async () => {
			throw new Error("down");
		},
	});
	assert.deepEqual(at, { provider: "HighLevel", fileId: "m1", inSearch: null, moved: false });
});

test("the vectors route reads and saves at the search address, and says whether searches list the file", () => {
	const src = read("app/api/cards/vectors/route.ts");
	assert.equal(src.match(/searchAddressOf\(supabase, userId, \{ provider, fileId \}\)/g)?.length, 2);
	assert.match(src, /ownCardsToEmbed\(supabase, \{ provider: at\.provider, fileId: at\.fileId \}\)/);
	assert.match(src, /saveOwnCardVectors\(supabase, \{ provider: at\.provider, fileId: at\.fileId \}/);
	assert.match(src, /inSearch: at\.inSearch/);
	assert.match(read("packages/actioneditor-editor/editor/CardsExplorer.tsx"), /out\.notInSearch \? t\("meaning\.notInSearch"/);
});

test("a new address joins its twin's file id, unless it has records of its own", () => {
	const sql = read("supabase/migrations/20261222160000_source_file_twin_address.sql");
	assert.match(sql, /create or replace function public\.source_file_ids\(p_providers text\[\], p_file_ids text\[\], p_create boolean default true\)/);
	const join = sql.slice(sql.indexOf("An address whose twin is named already"), sql.indexOf("select array_agg"));
	assert.match(join, /select w\.provider, w\.file_id, t\.canonical_id, t\.offset_ms/);
	assert.match(join, /case w\.provider when 'HighLevel' then 'SharedStorage' else 'HighLevel' end/);
	assert.match(join, /not public\.source_file_address_derived\(w\.provider, w\.file_id\)/);
	assert.match(join, /on conflict on constraint source_file_aliases_pkey do nothing/);
	// The join runs before new ids are made, and only when ids may be made.
	assert.ok(sql.indexOf("if coalesce(p_create, true) then") < sql.indexOf("An address whose twin"));
	assert.ok(sql.indexOf("An address whose twin") < sql.indexOf("gen_random_uuid()"));
});

// ── The copy in a person's own storage ───────────────────────────────────────

const block = (n: number, dim = 4): MeaningBlock => ({
	model: "m-v2",
	dim,
	rows: Array.from({ length: n }, (_, i) => ({ id: `HighLevel:f1:${i}`, kind: "speech" as const, t0: i, t1: i + 1, textHash: `hash${i}`, snippet: `line ${i}` })),
	vectors: Float32Array.from({ length: n * dim }, (_, i) => (i % 7) / 7 - 0.4),
});
const address = { provider: "HighLevel", fileId: "f1" };

test("a block packs to a copy and reads back the same", () => {
	const b = block(3);
	const copy = packVectorCopy(address, b);
	assert.ok(copy);
	const again = readVectorCopy(JSON.parse(JSON.stringify(copy)));
	assert.ok(again);
	const back = blockOfVectorCopy(again);
	assert.ok(back);
	assert.deepEqual(back.rows, b.rows);
	assert.deepEqual([...back.vectors], [...b.vectors]);
	// A spoken card's second vector keeps its mark.
	const two = block(2);
	two.rows[1] = { ...two.rows[0], own: true };
	const twoBack = readVectorCopy(JSON.parse(JSON.stringify(packVectorCopy(address, two))));
	assert.deepEqual(twoBack?.rows, two.rows);
	assert.equal(packVectorCopy(address, null), null);
	assert.equal(packVectorCopy(address, block(VECTOR_COPY_MAX_ROWS + 1, 1)), null);
});

test("a file that is not a copy is never read as one", () => {
	const copy = packVectorCopy(address, block(2));
	assert.ok(copy);
	assert.equal(readVectorCopy(null), null);
	assert.equal(readVectorCopy({ ...copy, v: 2 }), null);
	assert.equal(readVectorCopy({ ...copy, dim: 0 }), null);
	assert.equal(readVectorCopy({ ...copy, rows: [] }), null);
	assert.equal(readVectorCopy({ ...copy, rows: [{ ...copy.rows[0], kind: "other" }, copy.rows[1]] }), null);
	assert.equal(readVectorCopy({ ...copy, rows: [{ ...copy.rows[0], t1: -1 }, copy.rows[1]] }), null);
	// A row more than there are vectors for.
	assert.equal(readVectorCopy({ ...copy, rows: [...copy.rows, copy.rows[0]] }), null);
	assert.equal(readVectorCopy({ ...copy, vectors: `${copy.vectors}AAAA` }), null);
	// The right length, but not base64.
	const bad = readVectorCopy({ ...copy, vectors: "!".repeat(copy.vectors.length) });
	assert.ok(bad);
	assert.equal(blockOfVectorCopy(bad), null);
});

/** card_vector_copies in memory behind the calls vector-copies.ts makes. */
function copiesDb() {
	const rows: Array<Record<string, unknown>> = [];
	const client = {
		from(table: string) {
			assert.equal(table, VECTOR_COPIES);
			const filters: Array<[string, unknown]> = [];
			let max = Infinity;
			const found = () => rows.filter((r) => filters.every(([k, v]) => r[k] === v)).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, max);
			const q = {
				select: () => q,
				eq: (k: string, v: unknown) => (filters.push([k, v]), q),
				order: () => q,
				limit: (n: number) => ((max = n), q),
				maybeSingle: async () => ({ data: found()[0] ?? null, error: null }),
				then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: found(), error: null }).then(ok),
				upsert: async (row: Record<string, unknown>) => {
					const at = rows.findIndex((r) => r.user_id === row.user_id && r.provider === row.provider && r.provider_file_id === row.provider_file_id);
					if (at >= 0) rows[at] = row;
					else rows.push(row);
					return { error: null };
				},
			};
			return q;
		},
	};
	// biome-ignore lint/suspicious/noExplicitAny: stands in for SupabaseClient
	return { rows, client: client as any };
}

/** A person's folder in memory: a writer that numbers what it keeps. */
function folder(opts: { fail?: boolean } = {}) {
	const kept = new Map<string, string>();
	const removed: string[] = [];
	let n = 0;
	const writer = {
		provider: "s3",
		upload: async (_creds: unknown, _location: unknown, file: { name: string; contentType: string; bytes: ArrayBuffer }) => {
			if (opts.fail) throw new Error("no write access");
			assert.match(file.name, /^action-editor-search-[0-9a-f]{16}\.json$/);
			assert.equal(file.contentType, "application/json");
			const key = `k${++n}`;
			kept.set(key, new TextDecoder().decode(file.bytes));
			return { key };
		},
		read: async (_creds: unknown, ref: { key: string }) => ({ url: `https://bucket.example/${ref.key}`, portable: true }),
		remove: async (_creds: unknown, ref: { key: string }) => {
			removed.push(ref.key);
			kept.delete(ref.key);
		},
	} as unknown as StorageWriter;
	const creds = {} as never;
	const deps: VectorCopyDeps = {
		place: async () => ({ provider: "s3", connectionId: "c1", location: { bucket: "b" }, label: "S3: b/search", writer, creds }),
		writerOf: async (_user, provider, connectionId) => (provider === "s3" && connectionId === "c1" ? { writer, creds } : null),
		fetch: (async (url: string) => {
			const body = kept.get(String(url).split("/").pop() ?? "");
			return body === undefined ? new Response("", { status: 404 }) : new Response(body);
		}) as typeof fetch,
		now: () => new Date("2026-12-22T10:00:00Z"),
	};
	return { kept, removed, deps };
}

test("a copy is written to the person's folder, listed, and read back checked", async () => {
	const db = copiesDb();
	const f = folder();
	const copy = packVectorCopy(address, block(3));
	const saved = await saveVectorCopy(db.client, "ana", address, copy, "m-v2", f.deps);
	assert.deepEqual(saved, { kept: true, place: "S3: b/search", cards: 3 });
	assert.equal(db.rows.length, 1);
	// The database holds where the file is, and none of its vectors.
	assert.deepEqual(db.rows[0].ref, { key: "k1" });
	assert.ok(!JSON.stringify(db.rows[0]).includes(copy?.vectors ?? "x"));
	assert.deepEqual(await listVectorCopies(db.client, "ana", "m-v2"), [{ provider: "HighLevel", fileId: "f1", cards: 3, updatedAt: "2026-12-22T10:00:00.000Z" }]);
	assert.deepEqual(await listVectorCopies(db.client, "ben", "m-v2"), []);

	const back = await loadVectorCopy(db.client, "ana", address, "m-v2", f.deps);
	assert.deepEqual(back, copy);
	// Another model's copy, another person's, another file's: none.
	assert.equal(await loadVectorCopy(db.client, "ana", address, "m-v3", f.deps), null);
	assert.equal(await loadVectorCopy(db.client, "ben", address, "m-v2", f.deps), null);
	assert.equal(await loadVectorCopy(db.client, "ana", { provider: "HighLevel", fileId: "f2" }, "m-v2", f.deps), null);

	// A second save replaces the first, and the older object is removed.
	await saveVectorCopy(db.client, "ana", address, packVectorCopy(address, block(4)), "m-v2", f.deps);
	assert.equal(db.rows.length, 1);
	assert.equal(db.rows[0].cards, 4);
	assert.deepEqual(f.removed, ["k1"]);
	assert.deepEqual([...f.kept.keys()], ["k2"]);
});

test("what is in the folder is not trusted: an edited file, or one of another file, loads nothing", async () => {
	const db = copiesDb();
	const f = folder();
	await saveVectorCopy(db.client, "ana", address, packVectorCopy(address, block(2)), "m-v2", f.deps);
	f.kept.set("k1", "not json");
	assert.equal(await loadVectorCopy(db.client, "ana", address, "m-v2", f.deps), null);
	f.kept.set("k1", JSON.stringify(packVectorCopy({ provider: "HighLevel", fileId: "other" }, block(2))));
	assert.equal(await loadVectorCopy(db.client, "ana", address, "m-v2", f.deps), null);
	f.kept.delete("k1");
	assert.equal(await loadVectorCopy(db.client, "ana", address, "m-v2", f.deps), null);
});

test("no folder, a wrong model or a failed write keeps nothing and says why", async () => {
	const db = copiesDb();
	const copy = packVectorCopy(address, block(2));
	assert.deepEqual(await saveVectorCopy(db.client, "ana", address, copy, "m-v2", { place: async () => null }), { kept: false, reason: "no-folder" });
	assert.deepEqual(await saveVectorCopy(db.client, "ana", address, copy, "m-v3", folder().deps), { kept: false, reason: "empty" });
	assert.deepEqual(await saveVectorCopy(db.client, "ana", address, { nonsense: true }, "m-v2", folder().deps), { kept: false, reason: "empty" });
	const failed = await saveVectorCopy(db.client, "ana", address, copy, "m-v2", folder({ fail: true }).deps);
	assert.deepEqual(failed, { kept: false, reason: "failed", detail: "no write access" });
	assert.equal(db.rows.length, 0);
});

test("the copy's table is closed to browsers, and the route checks the file can be opened", () => {
	const sql = read("supabase/migrations/20261222170000_card_vector_copies.sql");
	assert.match(sql, /enable row level security/);
	assert.match(sql, /revoke all on table public\.card_vector_copies from public, anon, authenticated/);
	const route = read("app/api/cards/vectors/copy/route.ts");
	assert.equal(route.match(/await assertFileReachable\(/g)?.length, 2);
	assert.equal(route.match(/if \(!userId\) return Response\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\)/g)?.length, 2);
});
