/**
 * What the source store holds of a file goes when the file or its account
 * does (lib/source/store/forget.ts), and a request never asks a namespace
 * for more query slots than it has (lib/source/store/turbopuffer.ts).
 */
import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { forgetFile, forgetUserFiles } from "../lib/source/store/forget";
import { LOOK_NAMESPACE, putLookWindows } from "../lib/source/store/look";
import {
	DETECTION_NAMESPACE,
	matchPeople,
	PERSON_NAMESPACE,
	putDetections,
	putPeople,
	putSpeakers,
	SPEAKER_NAMESPACE,
} from "../lib/source/store/people";
import { STORE_SLOTS_PER_REQUEST, storeQueryBatches, storeQuerySlots } from "../lib/source/store/turbopuffer";
import { memoryDb, memoryStore } from "./helpers/look-store";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const ON = { TURBOPUFFER_API_KEY: "k" };
const axis = (dim: number, a: number) => Array.from({ length: dim }, (_, i) => (i === a ? 1 : 0));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("an exact search takes two slots, a count four, anything else one", () => {
	assert.equal(storeQuerySlots({ rank_by: ["v", "kNN", [1]] }), 2);
	assert.equal(storeQuerySlots({ rank_by: ["look", "ANN", [1]] }), 1);
	assert.equal(storeQuerySlots({ rank_by: ["id", "asc"] }), 1);
	assert.equal(storeQuerySlots({ aggregate_by: { n: ["Count"] } }), 4);
});

test("queries are cut into requests that fit the slots, in order", () => {
	const exact = Array.from({ length: 9 }, (_, i) => ({ rank_by: ["v", "kNN", [i]] }));
	// Nine exact searches asked for 18 slots in one request and were refused.
	assert.deepEqual(storeQueryBatches(exact).map((b) => b.length), [8, 1]);
	assert.deepEqual(storeQueryBatches(exact).flat(), exact);
	const plain = Array.from({ length: 20 }, (_, i) => ({ rank_by: ["id", "asc"], limit: i }));
	assert.deepEqual(storeQueryBatches(plain).map((b) => b.length), [16, 4]);
	const mixed = [{ aggregate_by: {} }, ...exact.slice(0, 7)];
	for (const batch of storeQueryBatches(mixed)) {
		assert.ok(batch.reduce((n, q) => n + storeQuerySlots(q), 0) <= STORE_SLOTS_PER_REQUEST);
	}
	assert.deepEqual(storeQueryBatches([]), []);
});

test("matching many people sends no request over the slots and still answers each in order", async () => {
	const store = accountStore();
	const opts = { env: ON, fetch: store.fetch };
	const file = { provider: "SharedStorage", fileId: "f1" };
	await putPeople("face", file, Array.from({ length: 12 }, (_, i) => ({ cluster: i, tSec: i, count: 3, embedding: axis(512, i) })), opts);
	const found = await matchPeople("face", Array.from({ length: 12 }, (_, i) => axis(512, i)), [file], 0.9, opts);
	assert.deepEqual(found.map((m) => m.map((p) => p.cluster)), Array.from({ length: 12 }, (_, i) => [i]));
	const asked = store.requests.filter((r) => r.path === "/query").map((r) => ((r.body.queries as unknown[]) ?? [r.body]).length);
	assert.deepEqual(asked, [8, 4]);
});

/** The namespaces the requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** A store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function accountStore() {
	const store = memoryStore();
	const fetch = (url: string, init: RequestInit) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

async function seeded() {
	const store = accountStore();
	const opts = { env: ON, fetch: store.fetch };
	const files = [
		{ provider: "SharedStorage", fileId: "gone" },
		{ provider: "SharedStorage", fileId: "kept" },
		{ provider: "Campaign", fileId: "catalog" },
	];
	for (const [i, f] of files.entries()) {
		await putLookWindows(f.provider, f.fileId, [{ t0: 0, t1: 4, embedding: axis(512, i) }], opts);
		for (const kind of ["face", "appearance"] as const) {
			const dim = kind === "face" ? 512 : 384;
			await putDetections(kind, f, [{ id: uuid(i + 1), tSec: 1, embedding: axis(dim, i) }], [], opts);
			await putPeople(kind, f, [{ cluster: 0, tSec: 1, count: 1, embedding: axis(dim, i) }], opts);
		}
		await putSpeakers(f, [{ voice: 0, embedding: axis(512, i) }], { ...opts, model: "m" });
	}
	const row = (f: { provider: string; fileId: string }, user: string) => ({ provider: f.provider, provider_file_id: f.fileId, user_id: user });
	const voiceRow = (f: { provider: string; fileId: string }) => ({ provider: f.provider, provider_file_id: f.fileId, voice: 0 });
	const db = memoryDb({
		source_vision_index: [row(files[0], "u1"), row(files[1], "u2"), row(files[2], "u1")],
		source_segment_index: [row(files[0], "u1")],
		source_face_embeddings: files.map((f) => row(f, "")),
		source_appearance_embeddings: files.map((f) => row(f, "")),
		source_segment_embeddings: files.map((f) => row(f, "")),
		source_speakers: files.map(voiceRow),
		source_speaker_turns: files.map(voiceRow),
		source_speaker_parts: files.map((f) => ({ provider: f.provider, provider_file_id: f.fileId, part: 0 })),
		source_character_matches: [
			{ from_provider: "SharedStorage", from_file_id: "gone", to_provider: "SharedStorage", to_file_id: "kept" },
			{ from_provider: "SharedStorage", from_file_id: "kept", to_provider: "SharedStorage", to_file_id: "gone" },
			{ from_provider: "SharedStorage", from_file_id: "kept", to_provider: "Campaign", to_file_id: "catalog" },
		],
	});
	const spaces = [
		LOOK_NAMESPACE,
		DETECTION_NAMESPACE.face,
		DETECTION_NAMESPACE.appearance,
		PERSON_NAMESPACE.face,
		PERSON_NAMESPACE.appearance,
		SPEAKER_NAMESPACE,
	];
	const held = () => spaces.map((s) => store.records(s).length);
	return { store, opts, db, held };
}

test("a deleted file's records leave every namespace, then its rows go; other files are untouched", async () => {
	const { opts, db, held } = await seeded();
	assert.deepEqual(held(), [3, 3, 3, 3, 3, 3]);
	const n = await forgetFile(db.client as SupabaseClient, { fileId: "gone", providers: ["SharedStorage", "HighLevel"] }, opts);
	assert.equal(n, 1);
	assert.deepEqual(held(), [2, 2, 2, 2, 2, 2], "its voices too");
	// Every write and removal named the account's own namespaces, never the shared names.
	for (const s of [LOOK_NAMESPACE, ...Object.values(DETECTION_NAMESPACE), ...Object.values(PERSON_NAMESPACE), SPEAKER_NAMESPACE]) assert.ok(sentTo.has(ns(s)), s);
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)));
	assert.deepEqual(db.tables.source_vision_index.map((r) => r.provider_file_id), ["kept", "catalog"]);
	assert.equal(db.tables.source_segment_index.length, 0);
	assert.equal(db.tables.source_face_embeddings.length, 2);
	assert.equal(db.tables.source_appearance_embeddings.length, 2);
	assert.equal(db.tables.source_segment_embeddings.length, 2);
	for (const table of ["source_speakers", "source_speaker_turns", "source_speaker_parts"]) {
		assert.deepEqual(db.tables[table].map((r) => r.provider_file_id), ["kept", "catalog"], `${table} rows go with the file`);
	}
	assert.deepEqual(db.tables.source_character_matches.map((r) => r.to_file_id), ["catalog"]);
});

test("a file id indexed only under another provider is left alone, and an unindexed file calls nothing", async () => {
	const { store, opts, db, held } = await seeded();
	const before = store.requests.length;
	assert.equal(await forgetFile(db.client as SupabaseClient, { fileId: "gone", providers: ["HighLevel"] }, opts), 0);
	assert.equal(await forgetFile(db.client as SupabaseClient, { fileId: "never-indexed" }, opts), 0);
	assert.equal(store.requests.length, before);
	assert.deepEqual(held(), [3, 3, 3, 3, 3, 3]);
	assert.equal(db.writes.length, 0);
});

test("when the store refuses, the rows stay so the records can still be found", async () => {
	const { db } = await seeded();
	const refuse = async () => new Response("down", { status: 503 });
	await assert.rejects(forgetFile(db.client as SupabaseClient, { fileId: "gone" }, { env: ON, fetch: refuse }), /503/);
	assert.equal(db.tables.source_vision_index.length, 3);
	assert.equal(db.writes.length, 0);
});

test("an account's files all go, limited to the providers named", async () => {
	const { opts, db, held } = await seeded();
	const gone = await forgetUserFiles(db.client as SupabaseClient, "u1", { ...opts, providers: ["SharedStorage"] });
	assert.deepEqual(gone, [{ provider: "SharedStorage", fileId: "gone" }]);
	assert.deepEqual(held(), [2, 2, 2, 2, 2, 2]);
	const rest = await forgetUserFiles(db.client as SupabaseClient, "u1", opts);
	assert.deepEqual(rest, [{ provider: "Campaign", fileId: "catalog" }]);
	assert.deepEqual(held(), [1, 1, 1, 1, 1, 1]);
	assert.deepEqual(db.tables.source_vision_index.map((r) => r.user_id), ["u2"]);
	assert.deepEqual(db.tables.source_speakers.map((r) => r.provider_file_id), ["kept"]);
});

test("every path that deletes a file where it lives clears its records", () => {
	for (const path of [
		"integrations/highlevel/routes/media/delete.ts",
		"lib/mcp/tools/sources.ts",
	]) {
		assert.match(read(path), /forgetFileQuietly\(/, path);
	}
});
