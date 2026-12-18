/**
 * Card meaning vectors made on a person's own machine, from a button
 * (lib/source/store/card-vectors-own.ts, behind SOURCE_CARD_VECTORS on top
 * of SOURCE_STORE_WRITE) over 70 of the records test's cards, with the
 * turbopuffer stand-in (test/helpers/text-store.ts) and the identity
 * functions' model:
 *
 *   - the flag needs the store's write flag and key too;
 *   - an ask gives the cards that need a vector, 64 at a time, with the
 *     text and its hash; a file not in the store has none and says why;
 *   - a save keeps each whole vector with the model's name and the hash of
 *     its text, and the next ask gives the rest; after the last, none wait;
 *   - a vector of another size, not unit length or not finite, one for a
 *     card that is gone or whose words changed, and one sent twice are
 *     counted and never stored; another model's name refuses the save;
 *   - an unchanged card is never asked for again; a changed one is;
 *   - nothing is queued or marked: no job, no wait, no automatic writer
 *     left in the records write, its sweep or where a job ends;
 *   - the routes: signed in, the file reachable, off while the flag is.
 *
 * No network.
 *
 *   pnpm exec tsx --test test/source-store-card-vectors.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addressKey, canonicalOfMany } from "../lib/source/identity";
import { cardsNeedingVectors, cardText, cardTextHash } from "../lib/source/store/card-vectors";
import { OWN_VECTORS_PER_ASK, ownCardsToEmbed, readOwnVector, saveOwnCardVectors } from "../lib/source/store/card-vectors-own";
import type { CardRecord } from "../lib/source/store/records/types";
import { sourceCardVectorsOn } from "../lib/source/store/records-hooks";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { EMBED_CARDS_MODEL, packVector } from "../lib/text-embed/cards-job";
import { MEANING_DIM, MEANING_NAME } from "../lib/text-embed/shared/multilingual";
import { identityDb } from "./helpers/identity-db";
import { memoryDb } from "./helpers/look-store";
import { ADDRESS, fixtureRecords } from "./helpers/source-store-fixture";
import { textStore } from "./helpers/text-store";

type Rec = Record<string, unknown>;
type Address = { provider: string; fileId: string };

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const ENV = { TURBOPUFFER_API_KEY: "test-key" };

delete process.env.SOURCE_IDENTITY_WRITE;

interface World {
	fake: ReturnType<typeof textStore>;
	mem: ReturnType<typeof memoryDb>;
	db: SupabaseClient;
	at: Address;
	canonical: string;
	/** The file's card records, as the store holds them. */
	cards: CardRecord[];
}

/** `n` of the fixture's cards in the store under the address's file, indexed by user_2f9. */
async function world(at: Address = ADDRESS, n = 70): Promise<World> {
	const fake = textStore();
	const identity = identityDb();
	const mem = memoryDb({
		source_record_marks: [],
		mcp_jobs: [],
		source_vision_index: [{ provider: at.provider, provider_file_id: at.fileId, user_id: "user_2f9" }],
	});
	const ids = identity.db as unknown as { rpc: (fn: string, args: Rec) => unknown; from: (table: string) => unknown };
	const rows = mem.client as { from: (table: string) => Rec };
	/** A new mark row takes the column's default, as supabase/schema.sql declares it (vectors_attempts not null default 0). */
	const marks = () => {
		const b = rows.from("source_record_marks");
		const upsert = b.upsert as (r: Rec | Rec[], o?: unknown) => unknown;
		const fill = (r: Rec) => ({ vectors_attempts: 0, ...r });
		b.upsert = (r: Rec | Rec[], o?: unknown) => upsert(Array.isArray(r) ? r.map(fill) : fill(r), o);
		return b;
	};
	const db = {
		rpc: (fn: string, args: Rec) => ids.rpc(fn, args),
		from: (table: string) => (table === "source_file_aliases" ? ids.from(table) : table === "source_record_marks" ? marks() : rows.from(table)),
	} as unknown as SupabaseClient;
	const ref = (await canonicalOfMany(db, [at], { create: true })).get(addressKey(at));
	assert.ok(ref);
	const { records } = await fixtureRecords(ref.canonicalId);
	const cards = records.filter((r): r is CardRecord => r.kind === "card").slice(0, n);
	assert.equal(cards.length, n);
	await turbopufferStore({ env: ENV, fetch: fake.fetch }).putRecords(cards);
	return { fake, mem, db, at, canonical: ref.canonicalId, cards };
}

const o = (w: World) => ({ env: ENV, fetch: w.fake.fetch });
const store = (w: World) => turbopufferStore(o(w));
const ask = (w: World) => ownCardsToEmbed(w.db, w.at, o(w));
const save = (w: World, vectors: unknown, model: unknown = EMBED_CARDS_MODEL) => saveOwnCardVectors(w.db, w.at, { model, vectors }, o(w));

/** A unit vector, a different one per `i`. */
function unit(i: number): Float32Array {
	const v = new Float32Array(MEANING_DIM);
	v[i % MEANING_DIM] = 1;
	return v;
}
/** What a tab sends for the texts it was given. */
const made = (texts: ReadonlyArray<{ id: string; textHash: string }>, from = 0) => texts.map((t, i) => ({ id: t.id, textHash: t.textHash, vector: packVector(unit(from + i)) }));
const jobs = (w: World) => w.mem.tables.mcp_jobs;
const marks = (w: World) => w.mem.tables.source_record_marks;

test("the flag needs SOURCE_STORE_WRITE and a store key too, and the model is the multilingual one", () => {
	const on = { SOURCE_CARD_VECTORS: "1", SOURCE_STORE_WRITE: "1", TURBOPUFFER_API_KEY: "k" };
	assert.equal(sourceCardVectorsOn(on), true);
	assert.equal(sourceCardVectorsOn({ ...on, SOURCE_CARD_VECTORS: "true" }), true);
	for (const off of [{ ...on, SOURCE_CARD_VECTORS: "0" }, { ...on, SOURCE_STORE_WRITE: "0" }, { ...on, TURBOPUFFER_API_KEY: "" }]) assert.equal(sourceCardVectorsOn(off), false);
	assert.equal(EMBED_CARDS_MODEL, MEANING_NAME);
	assert.equal(MEANING_DIM, 768);
});

test("an ask gives the cards that need a vector, 64 at a time, each with its text and the hash of it", async () => {
	const w = await world();
	const first = await ask(w);
	assert.equal(first.model, EMBED_CARDS_MODEL);
	assert.equal(first.cards, 70);
	assert.equal(first.waiting, 70);
	assert.equal(first.texts.length, OWN_VECTORS_PER_ASK);
	assert.equal(OWN_VECTORS_PER_ASK, 64);
	const byId = new Map(w.cards.map((c) => [c.id, c]));
	for (const t of first.texts) {
		const card = byId.get(t.id);
		assert.ok(card);
		assert.equal(t.text, cardText(card));
		assert.equal(t.textHash, cardTextHash(card));
	}
	assert.equal(jobs(w).length, 0, "asking queues nothing");
	assert.equal(marks(w).length, 0, "and marks nothing");
});

test("a file that is not in the store has nothing to embed, and says why", async () => {
	const w = await world();
	const other = { provider: w.at.provider, fileId: "66f2a9c4e1b7d30012ab0000" };
	const out = await ownCardsToEmbed(w.db, other, o(w));
	assert.deepEqual({ texts: out.texts, cards: out.cards, waiting: out.waiting }, { texts: [], cards: 0, waiting: 0 });
	assert.match(out.why ?? "", /not in the search store yet/);
	assert.deepEqual(await saveOwnCardVectors(w.db, other, { model: EMBED_CARDS_MODEL, vectors: made([{ id: "x", textHash: "y" }]) }, o(w)), { stored: 0, refused: 1, waiting: 0 });
});

test("a save keeps each vector with the model's name and the hash of its text; the next ask gives the rest, and after the last none wait", async () => {
	const w = await world();
	const first = await ask(w);
	assert.deepEqual(await save(w, made(first.texts)), { stored: 64, refused: 0, waiting: 6 });
	const stamps = await store(w).cardVectorStamps(w.canonical);
	assert.equal(stamps.size, 64);
	for (const t of first.texts) assert.deepEqual(stamps.get(t.id), { model: EMBED_CARDS_MODEL, textHash: t.textHash });
	const second = await ask(w);
	assert.equal(second.waiting, 6);
	assert.equal(second.texts.length, 6);
	assert.ok(second.texts.every((t) => !stamps.has(t.id)), "none asked for twice");
	assert.deepEqual(await save(w, made(second.texts, 64)), { stored: 6, refused: 0, waiting: 0 });
	const done = await ask(w);
	assert.deepEqual({ texts: done.texts, cards: done.cards, waiting: done.waiting }, { texts: [], cards: 70, waiting: 0 });
	assert.equal(cardsNeedingVectors(w.cards, await store(w).cardVectorStamps(w.canonical)).length, 0);
	assert.equal(jobs(w).length, 0);
	assert.equal(marks(w).length, 0);
});

test("a vector is read from base64 or numbers only when it is whole: 768 finite numbers of unit length", () => {
	const good = unit(3);
	assert.deepEqual(readOwnVector(packVector(good)), good);
	assert.deepEqual(readOwnVector(Array.from(good)), good);
	assert.equal(readOwnVector(packVector(new Float32Array(383))), null, "another size");
	assert.equal(readOwnVector(packVector(new Float32Array(MEANING_DIM))), null, "all zeros");
	assert.equal(readOwnVector(packVector(new Float32Array(MEANING_DIM).fill(1))), null, "not unit length");
	const nan = unit(1);
	nan[5] = Number.NaN;
	assert.equal(readOwnVector(packVector(nan)), null, "not finite");
	assert.equal(readOwnVector("x".repeat(100_000)), null, "too long to read");
	assert.equal(readOwnVector("!!!!"), null);
	assert.equal(readOwnVector(null), null);
	assert.equal(readOwnVector({}), null);
	// Close to unit length passes, as a quantized model's answer is.
	const near = unit(2);
	near[2] = 0.97;
	assert.ok(readOwnVector(packVector(near)));
});

test("a bad vector, one for a card that is gone or whose words changed, and one sent twice are counted and never stored", async () => {
	const w = await world();
	const { texts } = await ask(w);
	const sent = [
		{ id: texts[0].id, textHash: texts[0].textHash, vector: packVector(unit(0)) },
		{ id: texts[0].id, textHash: texts[0].textHash, vector: packVector(unit(1)) },
		{ id: texts[1].id, textHash: "0000000000000000", vector: packVector(unit(1)) },
		{ id: "card:gone", textHash: texts[2].textHash, vector: packVector(unit(2)) },
		{ id: texts[3].id, textHash: texts[3].textHash, vector: packVector(new Float32Array(MEANING_DIM)) },
		{ id: texts[4].id, textHash: texts[4].textHash, vector: "not base64" },
		{ id: texts[5].id, textHash: texts[5].textHash },
		null,
		"text",
	];
	assert.deepEqual(await save(w, sent), { stored: 1, refused: 8, waiting: 69 });
	assert.deepEqual([...(await store(w).cardVectorStamps(w.canonical)).keys()], [texts[0].id]);
	assert.deepEqual(await save(w, []), { stored: 0, refused: 0, waiting: 69 });
	assert.deepEqual(await save(w, "nothing"), { stored: 0, refused: 0, waiting: 69 });
});

test("another model's vectors are refused whole, and nothing of them is stored", async () => {
	const w = await world();
	const { texts } = await ask(w);
	for (const model of ["BAAI/bge-small-en-v1.5#fp32-cls-r1", "", null, 7]) await assert.rejects(save(w, made(texts), model), RangeError);
	assert.equal((await store(w).cardVectorStamps(w.canonical)).size, 0);
});

test("an unchanged card is never asked for again; one whose words changed is, and its old vector does not count", async () => {
	const w = await world(ADDRESS, 10);
	const first = await ask(w);
	assert.deepEqual(await save(w, made(first.texts)), { stored: 10, refused: 0, waiting: 0 });
	assert.equal((await ask(w)).texts.length, 0);
	const changed: CardRecord = { ...w.cards[4], ready: `${w.cards[4].ready} And one more thing.` };
	await store(w).putRecords([changed]);
	const again = await ask(w);
	assert.deepEqual(again.texts.map((t) => t.id), [changed.id]);
	assert.equal(again.texts[0].textHash, cardTextHash(changed));
	// The tab's answer to the old words arrives late: refused.
	assert.deepEqual(await save(w, made([{ id: changed.id, textHash: cardTextHash(w.cards[4]) }])), { stored: 0, refused: 1, waiting: 1 });
	assert.deepEqual(await save(w, made(again.texts)), { stored: 1, refused: 0, waiting: 0 });
});

test("nothing automatic is left: no queue after a records write, no sweep, no line where a job ends", () => {
	const write = read("lib/source/store/write.ts");
	assert.doesNotMatch(write, /card-vectors"|sweepCardVectors|cardVectorsAfterWrite/);
	const hooks = read("lib/source/store/records-hooks.ts");
	assert.doesNotMatch(hooks, /cardVectorsJobEnded|card-vectors"/);
	for (const path of ["app/api/worker/jobs/route.ts", "app/api/mcp/jobs/route.ts", "lib/mcp/job-domain-sync.ts"]) assert.doesNotMatch(read(path), /cardVectorsJobEnded/, path);
	const kept = read("lib/source/store/card-vectors.ts");
	assert.doesNotMatch(kept, /mcp_jobs|source_record_marks|vectors_due_at|runnerLive|\.insert\(|\.upsert\(/);
	const own = read("lib/source/store/card-vectors-own.ts");
	assert.doesNotMatch(own, /mcp_jobs|source_record_marks|dispatchBrowserJob|__workerOnly|setTimeout|setInterval/, "no job, no mark, no timer");
});

test("the routes: signed in, the file reachable by this account, and off while the flag is", () => {
	const route = read("app/api/cards/vectors/route.ts");
	assert.equal(route.match(/const userId = await linkRequestUser\(\);\s*if \(!userId\) return Response\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\);/g)?.length, 2);
	assert.equal(route.match(/await assertFileReachable\(supabase, userId, /g)?.length, 2, "before either reads or writes the store");
	assert.equal(route.match(/if \(!sourceCardVectorsOn\(\)\) return /g)?.length, 2);
	assert.ok(route.indexOf("assertFileReachable(supabase, userId, { provider, fileId, sourceId: typeof body") < route.indexOf("saveOwnCardVectors(supabase"));
	// The work is the tab's: the service asks, embeds here, saves, and asks again.
	const service = read("packages/actioneditor-editor/services/cards-meaning.ts");
	assert.match(service, /await import\("\.\/browser-text-embed\/client"\)/);
	assert.match(service, /kind: "passage"/);
	assert.doesNotMatch(service, /dispatch|mcp_jobs|setInterval/);
	// The button: only when cards wait, never started by itself.
	const view = read("packages/actioneditor-editor/editor/CardsExplorer.tsx");
	// A file on this computer gets the same button; its vectors are made and kept in the browser, nothing sent.
	assert.doesNotMatch(view, /provider === "Local"\) return;/);
	assert.match(service, /if \(file\.provider === LOCAL\) return \(await import\("\.\/local-card-meaning"\)\)\.localMeaningState\(file\.fileId\);/);
	assert.match(service, /if \(file\.provider === LOCAL\) return \(await import\("\.\/local-card-meaning"\)\)\.makeLocalMeaning\(file\.fileId, opts\);/);
	assert.doesNotMatch(read("packages/actioneditor-editor/services/local-card-meaning.ts"), /fetch\(|\/api\//, "nothing of a local file is sent");
	assert.match(view, /s\.on && s\.waiting > 0/);
	assert.equal(view.match(/makeFileMeaning\(/g)?.length, 1);
	assert.match(view, /onClick=\{\(\) => void start\(\)\}[^>]*>\s*\{row\.error \|\| row\.note \? t\("tryAgain"\) : t\("meaning\.make"\)\}/);
});
