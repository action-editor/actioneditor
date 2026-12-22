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
import { confirmVectorCopy, listVectorCopies, offerVectorCopy, VECTOR_COPIES, type VectorCopyDeps, vectorCopyRead } from "../lib/cards/vector-copies";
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

test("a possible match says so in its line; the search box lists them only when nothing else matched, under one note", () => {
	assert.ok(possibleMeaningSnippet("the sale ends Friday").startsWith(MEANING_POSSIBLE_PREFIX));
	assert.match(read("lib/ai-director/run-mcp-tool.ts"), /possible: true/);
	assert.match(read("lib/ai-director/guest-tools.ts"), /possibleMeaning: true/);
	const box = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	// Asked for only by a list that shows the note (the Sources tab), never with a filter on.
	assert.match(box, /const wantPossible = opts\?\.possible === true && !opts\?\.fileMatch;/);
	assert.match(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /useSourceSearch\(searchQuery, \{ local: true, possible: true,/);
	for (const picker of ["LibraryFilePicker.tsx", "LibraryImageTree.tsx"]) assert.doesNotMatch(read(`packages/actioneditor-editor/editor/${picker}`), /possible: true/);
	// Shown when the whole search is finished and found nothing: no name, transcript, moment or sure card.
	assert.match(box, /if \(!active \|\| !wantPossible \|\| loading \|\| localLoading \|\| error\) return null;\s+if \(remote\.length > 0 \|\| moments\.size > 0 \|\| \(onThisComputer\?\.hits\.length \?\? 0\) > 0 \|\| \(meantNow\?\.hits\.length \?\? 0\) > 0\) return null;/);
	assert.match(box, /const WEAK_MAX = 2;/);
	// The Director's note is taken off each line; the list says it once, in the person's language.
	assert.match(box, /snippet: \(row\.snippet as string\)\.slice\(MEANING_POSSIBLE_PREFIX\.length\)/);
	assert.match(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /search\.possible && \(\s+<p[^>]*>\s+\{t\("searchPossible"\)\}/);
	assert.match(read("lib/i18n/messages/en/pipelineSources.json"), /"searchPossible": "Nothing matched your words\. These are the closest by meaning/);
});

// ── The look model's download prompt ─────────────────────────────────────────

test("the search box searches quietly: the look model is used when it is here, never asked for", () => {
	assert.match(read("packages/actioneditor-editor/editor/SourceSearch.tsx"), /searchLocalLibrary\(query, \{ visual: true, quiet: true, \.\.\.\(possible \? \{ possibleMeaning: true \} : \{\}\) \}\)/);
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

/** A person's folder in memory: a writer that offers one-file addresses, as a provider does. */
function folder(opts: { fresh?: boolean; needsToken?: boolean } = {}) {
	/** What the "provider" holds: key → size. A tab's upload is played by `put`. */
	const kept = new Map<string, number>();
	const removed: string[] = [];
	let n = 0;
	const writer = {
		provider: "s3",
		directUpload: async (_creds: unknown, _location: unknown, file: { name: string; contentType: string; origin?: string }) => {
			assert.match(file.name, /^action-editor-search-[0-9a-f]{16}\.json$/);
			assert.equal(file.contentType, "application/json");
			assert.equal(file.origin, "https://site.example");
			// S3 writes over one key; a provider like Drive makes a new object each time (`fresh`).
			const key = opts.fresh ? `k${++n}` : file.name;
			return { url: `https://bucket.example/${key}?signed=1`, method: "PUT" as const, headers: { "Content-Type": file.contentType }, ref: { key }, expiresAt: "" };
		},
		upload: async () => {
			throw new Error("the server never writes the copy itself");
		},
		stat: async (_creds: unknown, ref: { key: string }) => (kept.has(ref.key) ? { size: kept.get(ref.key) ?? null } : null),
		read: async (_creds: unknown, ref: { key: string }) =>
			opts.needsToken
				? { url: `https://api.example/files/${ref.key}`, headers: { Authorization: "Bearer person-token" }, portable: false, crossSiteBlocked: true }
				: { url: `https://bucket.example/${ref.key}?read=1`, portable: true },
		remove: async (_creds: unknown, ref: { key: string }) => {
			removed.push(ref.key);
			kept.delete(ref.key);
		},
	} as unknown as StorageWriter;
	const creds = {} as never;
	let clock = Date.parse("2026-12-22T10:00:00Z");
	const deps: VectorCopyDeps = {
		place: async () => ({ provider: "s3", connectionId: "c1", location: { bucket: "b" }, label: "S3: b/search", writer, creds }),
		writerOf: async (_user, provider, connectionId) => (provider === "s3" && connectionId === "c1" ? { writer, creds } : null),
		sign: (data) => `signed:${JSON.stringify(data)}`,
		verify: (signed) => (signed.startsWith("signed:") ? JSON.parse(signed.slice(7)) : null),
		origin: () => "https://site.example",
		throughUrl: (_u, c, p, r) => `https://site.example/api/storage/output/${p}-${c}-${r.key}`,
		now: () => new Date(clock),
	};
	/** The tab's own upload to the offered address. */
	const put = (url: string, size = 900) => kept.set(new URL(url).pathname.slice(1), size);
	return { kept, removed, deps, put, later: (ms: number) => (clock += ms) };
}

test("the tab is offered an address in the person's folder, uploads there itself, and the confirm notes where the file is", async () => {
	const db = copiesDb();
	const f = folder();
	const offer = await offerVectorCopy(db.client, "ana", address, f.deps);
	assert.ok(offer.offered);
	assert.equal(offer.upload_method, "PUT");
	assert.equal(offer.place, "S3: b/search");
	assert.match(offer.upload_url, /^https:\/\/bucket\.example\/action-editor-search-[0-9a-f]{16}\.json\?signed=1$/);
	// Nothing is noted until the file is there.
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", address, { ticket: offer.ticket, model: "m-v2", cards: 3 }, f.deps), { kept: false, reason: "not-there" });
	assert.equal(db.rows.length, 0);

	f.put(offer.upload_url);
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", address, { ticket: offer.ticket, model: "m-v2", cards: 3 }, f.deps), { kept: true, place: "S3: b/search", cards: 3 });
	assert.equal(db.rows.length, 1);
	assert.equal(db.rows[0].bytes, 900);
	assert.deepEqual(await listVectorCopies(db.client, "ana", "m-v2"), [{ provider: "HighLevel", fileId: "f1", cards: 3, updatedAt: "2026-12-22T10:00:00.000Z" }]);
	assert.deepEqual(await listVectorCopies(db.client, "ben", "m-v2"), []);

	// The tab reads from the provider's own address; nobody else's copy, no other model's, no other file's.
	const key = String((db.rows[0].ref as { key: string }).key);
	assert.deepEqual(await vectorCopyRead(db.client, "ana", address, "m-v2", f.deps), { url: `https://bucket.example/${key}?read=1`, through: false });
	assert.equal(await vectorCopyRead(db.client, "ana", address, "m-v3", f.deps), null);
	assert.equal(await vectorCopyRead(db.client, "ben", address, "m-v2", f.deps), null);
	assert.equal(await vectorCopyRead(db.client, "ana", { provider: "HighLevel", fileId: "f2" }, "m-v2", f.deps), null);

	// Written over in place: the same object is the new copy, and it is not removed.
	const again = await offerVectorCopy(db.client, "ana", address, f.deps);
	assert.ok(again.offered);
	f.put(again.upload_url, 1200);
	await confirmVectorCopy(db.client, "ana", address, { ticket: again.ticket, model: "m-v2", cards: 4 }, f.deps);
	assert.equal(db.rows.length, 1);
	assert.equal(db.rows[0].cards, 4);
	assert.deepEqual(f.removed, []);
	assert.equal(f.kept.size, 1);
});

test("a provider that makes a new object each time has its older copy removed", async () => {
	const db = copiesDb();
	const f = folder({ fresh: true });
	for (const cards of [2, 5]) {
		const offer = await offerVectorCopy(db.client, "ana", address, f.deps);
		assert.ok(offer.offered);
		f.put(offer.upload_url);
		await confirmVectorCopy(db.client, "ana", address, { ticket: offer.ticket, model: "m-v2", cards }, f.deps);
	}
	assert.deepEqual(f.removed, ["k1"]);
	assert.deepEqual([...f.kept.keys()], ["k2"]);
	assert.deepEqual(db.rows[0].ref, { key: "k2" });
});

test("a ticket is good only for its person, its file and half an hour, and only as signed", async () => {
	const db = copiesDb();
	const f = folder();
	const offer = await offerVectorCopy(db.client, "ana", address, f.deps);
	assert.ok(offer.offered);
	f.put(offer.upload_url);
	const bad = { kept: false, reason: "bad-ticket" };
	const given = { ticket: offer.ticket, model: "m-v2", cards: 3 };
	assert.deepEqual(await confirmVectorCopy(db.client, "ben", address, given, f.deps), bad);
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", { provider: "HighLevel", fileId: "f2" }, given, f.deps), bad);
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", address, { ...given, ticket: offer.ticket.slice(7) }, f.deps), bad);
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", address, { ...given, ticket: { vc: 1 } }, f.deps), bad);
	f.later(31 * 60_000);
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", address, given, f.deps), bad);
	assert.equal(db.rows.length, 0);
});

test("no folder offers nothing, and a file too large to be a copy is removed and not noted", async () => {
	const db = copiesDb();
	assert.deepEqual(await offerVectorCopy(db.client, "ana", address, { place: async () => null }), { offered: false, reason: "no-folder" });
	const f = folder();
	const offer = await offerVectorCopy(db.client, "ana", address, f.deps);
	assert.ok(offer.offered);
	f.put(offer.upload_url, 20_000_000);
	assert.deepEqual(await confirmVectorCopy(db.client, "ana", address, { ticket: offer.ticket, model: "m-v2", cards: 3 }, f.deps), { kept: false, reason: "too-large" });
	assert.equal(db.rows.length, 0);
	assert.equal(f.kept.size, 0);
});

test("a provider that reads only with the person's token is read through the site's address, and the token never goes to the tab", async () => {
	const db = copiesDb();
	const f = folder({ needsToken: true });
	const offer = await offerVectorCopy(db.client, "ana", address, f.deps);
	assert.ok(offer.offered);
	f.put(offer.upload_url);
	await confirmVectorCopy(db.client, "ana", address, { ticket: offer.ticket, model: "m-v2", cards: 3 }, f.deps);
	const read = await vectorCopyRead(db.client, "ana", address, "m-v2", f.deps);
	assert.ok(read?.through);
	assert.match(read.url, /^https:\/\/site\.example\/api\/storage\/output\//);
	assert.ok(!JSON.stringify(read).includes("person-token"));
});

test("the server has no code that takes or hands out a copy's contents", () => {
	const lib = read("lib/cards/vector-copies.ts");
	assert.doesNotMatch(lib, /writer\.upload\(|\bfetch\(|import \{[^}]*readVectorCopy/);
	const route = read("app/api/cards/vectors/copy/route.ts");
	assert.doesNotMatch(route, /body\.copy|copy:/);
	const tab = read("packages/actioneditor-editor/services/account-card-meaning.ts");
	assert.match(tab, /sendDirectUpload\(/);
	assert.match(tab, /const got = await fetch\(from, \{ signal \}\)/);
});

test("the copy's table is closed to browsers, and the route checks the file can be opened", () => {
	const sql = read("supabase/migrations/20261222170000_card_vector_copies.sql");
	assert.match(sql, /enable row level security/);
	assert.match(sql, /revoke all on table public\.card_vector_copies from public, anon, authenticated/);
	const route = read("app/api/cards/vectors/copy/route.ts");
	assert.equal(route.match(/await assertFileReachable\(/g)?.length, 2);
	assert.equal(route.match(/if \(!userId\) return Response\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\)/g)?.length, 2);
});
