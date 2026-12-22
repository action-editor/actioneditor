/**
 * Split uploads written whole. Part
 * 1 is the records test's 30-minute file; parts 2 and 3 hold its vision rows,
 * voices and turns again at 20 and 40 minutes, their captions marked
 * "(part n)", so each seam overlaps by ten minutes:
 *
 *   - part 1 alone gives buildFileRecords' records, record for record;
 *   - three parts give each record once: an overlap's rows come from the
 *     later part from the seam's first millisecond, and nothing of a part's
 *     own reaches past the next part's start;
 *   - a re-index of one part changes only records that touch its stretch;
 *   - a part whose rows went changes only records that touch its stretch;
 *   - through the writer (the turbopuffer stand-in, the identity model): a
 *     pass on any part writes the whole file once and settles every part's
 *     mark, a part another write covered is skipped, a failure keeps every
 *     part due and the sweep writes the file once, a re-index rewrites only
 *     its stretch, and a deleted part's stretch goes;
 *   - a refused record is named (kind, record id, rule) on every part's mark,
 *     and a preview from any part builds the same records and writes nothing;
 *   - what each part's note lets its readers trust (lib/source/store/mark-note.ts):
 *     every part read and nothing refused is information only; a part with
 *     no rows, or a copy at a start whose rows were not the ones read, keeps
 *     rows. Through the real gate, part 1 answers from records only once
 *     SOURCE_STORE_READ_SPLIT names the reader (a split shadow before), and a
 *     later part, or part 1 without its own manifest, never does.
 *
 * Records are compared one at a time (sameRecords): a whole-list deepEqual
 * over thousands of records runs the process out of memory. No network.
 *
 *   pnpm exec tsx --test test/source-store-split-write.test.ts
 */

import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CardWord } from "../lib/cards/chunk";
import { loadFileWords } from "../lib/cards/store";
import type { ReachableSet } from "../lib/media/search/reachable";
import { reachableKeyOf } from "../lib/media/search/types";
import { addAlias } from "../lib/source/identity";
import { storeGate } from "../lib/source/store/gate";
import { storeFileKey } from "../lib/source/store/look";
import { markNote, splitWrittenNote } from "../lib/source/store/mark-note";
import { PEOPLE_DIM, PERSON_NAMESPACE, SPEAKER_NAMESPACE, speakerId } from "../lib/source/store/people";
import { type ReadDeps, readThrough, resetStoreReadCounts, storeReadCounts } from "../lib/source/store/read";
import { wordsFromStore } from "../lib/source/store/readers";
import {
	type AppearanceIn,
	buildFileRecords,
	type ClusterIn,
	type EntityTagIn,
	type FaceIn,
	type FileRows,
	KIND_CODES,
	type MomentIn,
	ms,
	type ObjectTagIn,
	RECORD_KINDS,
	recordFile,
	type SourceRecord,
	type TextRegionIn,
	type TurnIn,
	tagOf,
	type VisionIndexIn,
	type VoiceIn,
} from "../lib/source/store/records";
import { TEXT_NAMESPACE } from "../lib/source/store/records/namespaces";
import { type ChapterRecord, type FrameRecord, type PersonRecord, RecordShapeError, type SegmentRecord } from "../lib/source/store/records/types";
import { recordsAddressGone, recordsAfterPass } from "../lib/source/store/records-hooks";
import { PART_PEOPLE_STRIDE, type SplitPart, splitFileRecords } from "../lib/source/store/split-records";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker, type StoreFetch } from "../lib/source/store/turbopuffer";
import { markRecordsDue, previewFileRecords, RECORD_MARKS, retryDelayMs, sweepRecordMarks, writeFileRecords } from "../lib/source/store/write";
import { identityDb } from "./helpers/identity-db";
import { memoryDb, withStore } from "./helpers/look-store";
import { ADDRESS, DURATION_SEC, type Fixture, fixture, OPTS, rowsOf } from "./helpers/source-store-fixture";
import { textStore } from "./helpers/text-store";

type Rec = Record<string, unknown>;
type Address = { provider: string; fileId: string };
type Tables = Record<string, Rec[]>;

const ENV = { TURBOPUFFER_API_KEY: "test-key" };
const PART2 = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab77a2" };
const PART3 = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab77a3" };
const START2 = 1_200_000;
const START3 = 2_400_000;
/** Each part's own running time: the fixture's. */
const PART_MS = ms(DURATION_SEC);

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const aliasKey = (a: Address) => `${a.provider}\u0000${a.fileId}`;
const clone = <T>(rows: readonly T[]): T[] => rows.map((r) => structuredClone(r));
const unit = (axis: number, dim: number) => Array.from({ length: dim }, (_, i) => (i === axis ? 1 : 0));
const of = <T>(rows: readonly Rec[]): T[] => rows as unknown as T[];

// Identity's own write sites stay off here: the records' writer names the addresses it writes.
delete process.env.SOURCE_IDENTITY_WRITE;

// ─── The parts ───────────────────────────────────────────────────────────────

/** The tables a later part adds: the fixture's index, vision rows, voices and turns under the part's address, its captions marked. */
function partTables(fx: Fixture, a: Address, n: number): Tables {
	const where = { provider: a.provider, provider_file_id: a.fileId };
	const re = (rows: readonly Rec[], f: (r: Rec) => Rec = (r) => r) => rows.map((r) => ({ ...f(structuredClone(r)), ...where }));
	const marked = (r: Rec): Rec => ({
		...r,
		...(typeof r.caption === "string" ? { caption: `${r.caption} (part ${n})` } : {}),
		...(typeof r.still_url === "string" ? { still_url: r.still_url.split(ADDRESS.fileId).join(a.fileId) } : {}),
	});
	return {
		source_vision_index: re([fx.index]),
		source_speaker_turns: re(fx.turns),
		source_moments: re(fx.moments, marked),
		source_text_regions: re(fx.textRegions),
		source_object_tags: re(fx.objectTags),
		source_entity_tags: re(fx.entityTags),
		source_face_embeddings: re(fx.faces),
		source_appearance_embeddings: re(fx.appearance),
		source_speakers: re(fx.speakers),
	};
}

/** A later part's rows as the writer reads them (write.ts readFileRows "part"), its people as the store holds them. */
function laterRows(fx: Fixture, tables: Tables, a: Address): FileRows {
	const at = (table: string) => (tables[table] ?? []).filter((r) => r.provider === a.provider && r.provider_file_id === a.fileId);
	return {
		facts: { index: (at("source_vision_index")[0] ?? null) as VisionIndexIn | null, transcript: null, cardBuild: null, ideas: null },
		transcript: null,
		turns: of<TurnIn>(at("source_speaker_turns")),
		vision: {
			moments: of<MomentIn>(at("source_moments")),
			textRegions: of<TextRegionIn>(at("source_text_regions")),
			objectTags: of<ObjectTagIn>(at("source_object_tags")),
			entityTags: of<EntityTagIn>(at("source_entity_tags")),
			faces: of<FaceIn>(at("source_face_embeddings")),
			appearance: of<AppearanceIn>(at("source_appearance_embeddings")),
		},
		people: { voices: of<VoiceIn>(at("source_speakers")), facePeople: of<ClusterIn>(fx.facePeople), appearancePeople: of<ClusterIn>(fx.appearancePeople) },
		links: [],
	};
}

const headPart = (fx: Fixture): SplitPart => ({ offsetMs: 0, ordinal: 0, rows: rowsOf(fx), opts: { ...OPTS, momentsModel: String(fx.index.moments_model) } });

function laterPart(fx: Fixture, a: Address, offsetMs: number, ordinal: number, tables: Tables): SplitPart {
	return {
		offsetMs,
		ordinal,
		rows: laterRows(fx, tables, a),
		opts: {
			address: a,
			durationMs: PART_MS + offsetMs,
			momentsModel: String(fx.index.moments_model),
			speakersModel: String(fx.index.speakers_model),
			voicesWithVector: new Set([0, 1]),
		},
	};
}

/** Part 1 and the parts at 20 and 40 minutes, each from its own tables unless given. */
function threeParts(fx: Fixture, tables: { 2?: Tables; 3?: Tables } = {}): SplitPart[] {
	return [headPart(fx), laterPart(fx, PART2, START2, 1, tables[2] ?? partTables(fx, PART2, 2)), laterPart(fx, PART3, START3, 2, tables[3] ?? partTables(fx, PART3, 3))];
}

// ─── Comparing ───────────────────────────────────────────────────────────────

/** The same records in the same order, one at a time: a failure names the first difference. */
function sameRecords(actual: readonly SourceRecord[], expected: readonly SourceRecord[], what: string): void {
	const want = new Set(expected.map((r) => r.id));
	const got = new Set(actual.map((r) => r.id));
	const missing = expected.filter((r) => !got.has(r.id)).map((r) => r.id);
	const extra = actual.filter((r) => !want.has(r.id)).map((r) => r.id);
	assert.deepEqual(
		{ records: actual.length, missing: missing.slice(0, 3), extra: extra.slice(0, 3) },
		{ records: expected.length, missing: [], extra: [] },
		what,
	);
	actual.forEach((r, i) => {
		assert.equal(r.id, expected[i].id, `${what}: in id order`);
		assert.deepEqual(r, expected[i], `${what}: ${r.id}`);
	});
}

/** The ids of records that differ between two builds: made by one only, or made differently. */
function changed(before: readonly SourceRecord[], after: readonly SourceRecord[]): string[] {
	const a = new Map(before.map((r) => [r.id, r]));
	const b = new Map(after.map((r) => [r.id, r]));
	const out: string[] = [];
	for (const [id, r] of a) if (!isDeepStrictEqual(r, b.get(id))) out.push(id);
	for (const id of b.keys()) if (!a.has(id)) out.push(id);
	return out;
}

/** A record that reaches into [from, to), its end at `from` counted (a frame that runs to the seam). */
const touches = (r: SourceRecord | undefined, from: number, to: number) => !!r && r.t1_ms >= from && r.t0_ms < to;

/** Every record that differs touches [from, to) in one build or the other, or is the file record. */
function onlyInside(before: readonly SourceRecord[], after: readonly SourceRecord[], from: number, to: number): string[] {
	const diff = changed(before, after);
	const a = new Map(before.map((r) => [r.id, r]));
	const b = new Map(after.map((r) => [r.id, r]));
	const outside = diff.filter((id) => {
		const r = a.get(id) ?? b.get(id);
		return r?.kind !== "file" && !touches(a.get(id), from, to) && !touches(b.get(id), from, to);
	});
	assert.deepEqual(outside.slice(0, 5), [], `${outside.length} record(s) outside [${from}, ${to}) changed`);
	return diff;
}

/** Which part a frame's or a chapter's captions came from, by their mark. */
const marks = (captions: ReadonlyArray<string | undefined>) => [...new Set(captions.map((c) => /\(part (\d)\)$/.exec(c ?? "")?.[1] ?? "1"))];
const partAt = (t: number) => (t >= START3 ? "3" : t >= START2 ? "2" : "1");
const ofKind = <K extends SourceRecord["kind"]>(records: readonly SourceRecord[], kind: K) => records.filter((r) => r.kind === kind) as Array<Extract<SourceRecord, { kind: K }>>;

// ─── The builder ─────────────────────────────────────────────────────────────

test("part 1 alone gives the records buildFileRecords makes of its rows, record for record", async () => {
	const { fx, file } = await fixture();
	const head = headPart(fx);
	const whole = buildFileRecords(file, head.rows, head.opts).sort(byId);
	assert.ok(whole.length > 2500);
	sameRecords(splitFileRecords(file, [head]).sort(byId), whole, "part 1 alone");
});

test("three parts give every record once: an overlap is answered by the later part from the seam's first millisecond, and no part's own reach crosses the next start", async () => {
	const { fx, file } = await fixture();
	const records = splitFileRecords(file, threeParts(fx));
	const ids = records.map((r) => r.id);
	assert.equal(new Set(ids).size, ids.length, "each id once");

	// The frames: part 1's to 20 minutes, part 2's to 40, part 3's to its end, one per still time.
	const frames = ofKind(records, "frame").sort((a, b) => a.t0_ms - b.t0_ms);
	const local = [...new Set([fx.moments, fx.textRegions, fx.objectTags, fx.entityTags, fx.faces, fx.appearance].flatMap((rows) => rows.map((r) => ms(r.t_sec))))];
	const want = [
		...local.filter((t) => t < START2),
		...local.map((t) => t + START2).filter((t) => t < START3),
		...local.map((t) => t + START3),
	].sort((a, b) => a - b);
	assert.deepEqual(
		frames.map((f) => f.t0_ms),
		want,
	);
	for (const f of frames) {
		if (f.seen.length) assert.deepEqual(marks(f.seen.map((s) => s.caption)), [partAt(f.t0_ms)], `${f.id}: its part's captions only`);
		const next = f.t0_ms < START2 ? START2 : f.t0_ms < START3 ? START3 : Number.POSITIVE_INFINITY;
		assert.ok(f.until_ms <= next, `${f.id} runs to ${f.until_ms}, past the next part's start`);
	}
	// Right at the seams: the later part answers the seam's own millisecond, the part before the moment before it.
	const frameAt = (t: number) => {
		const f = frames.find((x) => x.t0_ms === t);
		assert.ok(f, `a frame at ${t}`);
		return f as FrameRecord;
	};
	for (const [t, part] of [
		[START2 - 3000, "1"],
		[START2, "2"],
		[START3 - 3000, "2"],
		[START3, "3"],
	] as const) {
		assert.deepEqual(marks(frameAt(t).seen.map((s) => s.caption)), [part], `the frame at ${t}`);
	}
	assert.ok(frameAt(START2 - 3000).until_ms <= START2);
	assert.equal(frames[frames.length - 1].t0_ms, START3 + Math.max(...local), "part 3 runs to its own end");

	// Chapters numbered over the whole file, each in its part's stretch.
	const chapters = ofKind(records, "chapter").sort((a, b) => a.t0_ms - b.t0_ms);
	assert.deepEqual(
		chapters.map((c) => c.ordinal),
		chapters.map((_, i) => i + 1),
	);
	for (const c of chapters as ChapterRecord[]) assert.deepEqual(marks([c.text]), [partAt(c.t0_ms)], c.id);
	assert.deepEqual([...new Set(chapters.map((c) => partAt(c.t0_ms)))], ["1", "2", "3"]);

	// People: each later part's numbered apart and named with its part; each voice heard only in its own stretch.
	const persons = ofKind(records, "person") as PersonRecord[];
	const voices = persons.filter((p) => p.source === "voice").sort((a, b) => a.n - b.n);
	assert.deepEqual(
		voices.map((p) => [p.n, p.label]),
		[
			[0, "Speaker 1"],
			[1, "Speaker 2"],
			[PART_PEOPLE_STRIDE, "Speaker 1 (part 2)"],
			[PART_PEOPLE_STRIDE + 1, "Speaker 2 (part 2)"],
			[2 * PART_PEOPLE_STRIDE, "Speaker 1 (part 3)"],
			[2 * PART_PEOPLE_STRIDE + 1, "Speaker 2 (part 3)"],
		],
	);
	for (const p of voices) {
		const part = String(Math.floor(p.n / PART_PEOPLE_STRIDE) + 1);
		for (const [t0] of p.ranges ?? []) assert.equal(partAt(t0), part, `${p.id} speaks at ${t0}`);
	}
	assert.deepEqual(persons.filter((p) => p.source === "face").map((p) => p.label), [
		"Face 1",
		"Face 2",
		"Face 3",
		"Face 1 (part 2)",
		"Face 2 (part 2)",
		"Face 3 (part 2)",
		"Face 1 (part 3)",
		"Face 2 (part 3)",
		"Face 3 (part 3)",
	]);

	// The transcript is part 1's, in whole-file seconds: its lines take part 2's voices once part 1's last turn is over.
	const headTurnsEnd = Math.max(...fx.turns.filter((t) => ms(t.start_sec) < START2).map((t) => ms(t.end_sec)));
	const segments = ofKind(records, "segment") as SegmentRecord[];
	const late = segments.filter((s) => s.t0_ms >= headTurnsEnd && s.voice !== undefined);
	const early = segments.filter((s) => s.t1_ms <= START2 && s.voice !== undefined);
	assert.ok(late.length > 20 && early.length > 100, `${late.length} late, ${early.length} early`);
	assert.ok(late.every((s) => (s.voice as number) >= PART_PEOPLE_STRIDE && (s.voice as number) < 2 * PART_PEOPLE_STRIDE));
	assert.ok(early.every((s) => (s.voice as number) < PART_PEOPLE_STRIDE));
	// Cards, signposts, links and ideas are part 1's, built once (their speaker features read every part's turns).
	for (const kind of ["card", "signpost", "link", "idea"] as const) {
		assert.deepEqual(
			ofKind(records, kind)
				.map((r) => r.id)
				.sort(),
			ofKind(splitFileRecords(file, [headPart(fx)]), kind)
				.map((r) => r.id)
				.sort(),
			kind,
		);
	}

	// The file: as long as its last part runs.
	const fileRecord = records.find((r) => r.kind === "file");
	assert.equal(fileRecord?.t1_ms, START3 + PART_MS);
});

test("a re-index of one part changes only the records that touch its stretch", async () => {
	const { fx, file } = await fixture();
	const before = splitFileRecords(file, threeParts(fx));
	// Part 2's objects named again and its who-is-talking pass run again (its two voices the other way round).
	const t2 = partTables(fx, PART2, 2);
	for (const r of t2.source_object_tags) if (r.label === "microphone") r.label = "mic stand";
	for (const r of t2.source_speaker_turns) r.voice = 1 - Number(r.voice);
	const after = splitFileRecords(file, threeParts(fx, { 2: t2 }));
	const diff = onlyInside(before, after, START2, START3);
	const byIdAfter = new Map(after.map((r) => [r.id, r]));
	const kinds = new Set(diff.map((id) => byIdAfter.get(id)?.kind));
	for (const kind of ["frame", "person", "segment"]) assert.ok(kinds.has(kind as SourceRecord["kind"]), `${kind} records changed`);
	assert.ok(diff.length > 500, `${diff.length} changed`);
});

test("a part whose rows went changes only the records that touch its stretch, and the part before answers its overlap again", async () => {
	const { fx, file } = await fixture();
	const before = splitFileRecords(file, threeParts(fx));
	// What the writer builds once part 3 holds nothing: parts 1 and 2 (write.ts buildSplitRecords leaves an empty part out).
	const after = splitFileRecords(file, threeParts(fx).slice(0, 2));
	const diff = onlyInside(before, after, START3, Number.POSITIVE_INFINITY);
	assert.ok(diff.length > 900);
	assert.ok(!after.some((r) => r.kind === "person" && (r as PersonRecord).n >= 2 * PART_PEOPLE_STRIDE), "part 3's people went");
	const late = ofKind(after, "frame").filter((f) => f.t0_ms >= START3);
	assert.ok(late.length > 200);
	for (const f of late) {
		assert.ok(f.t0_ms < START2 + PART_MS, "to where part 2's footage ends");
		if (f.seen.length) assert.deepEqual(marks(f.seen.map((s) => s.caption)), ["2"], f.id);
	}
	assert.equal(after.find((r) => r.kind === "file")?.t1_ms, START2 + PART_MS);
});

test("two parts at one start, or a part numbering a voice past the stride, are refused", async () => {
	const { fx, file } = await fixture();
	const [head, two] = threeParts(fx);
	assert.throws(() => splitFileRecords(file, [head, two, { ...two, ordinal: 2 }]), RecordShapeError);
	const loud = partTables(fx, PART2, 2);
	loud.source_speakers[0].voice = PART_PEOPLE_STRIDE;
	assert.throws(() => splitFileRecords(file, [head, laterPart(fx, PART2, START2, 1, loud)]), /10000 or more/);
	assert.throws(() => splitFileRecords(file, [{ ...head, offsetMs: 0.5 }]), RecordShapeError);
});

// ─── Through the writer ──────────────────────────────────────────────────────

interface World {
	fx: Fixture;
	fake: ReturnType<typeof textStore>;
	identity: ReturnType<typeof identityDb>;
	mem: ReturnType<typeof memoryDb>;
	db: SupabaseClient;
}

/** The namespaces the requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** A store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function accountStore(): ReturnType<typeof textStore> {
	const store = textStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

const upsert = (fake: ReturnType<typeof textStore>, namespace: string, rows: Rec[]) =>
	fake.fetch(`https://aws-us-east-1.turbopuffer.com/v2/namespaces/${ns(namespace)}`, { method: "POST", body: JSON.stringify({ upsert_rows: rows }) });

/** Part 1's rows as the database keeps them (test/source-store-write.test.ts tablesOf). */
function headTables(fx: Fixture): Tables {
	return {
		source_vision_index: clone([fx.index]),
		external_media_transcripts: [
			{
				provider: ADDRESS.provider,
				provider_file_id: ADDRESS.fileId,
				transcript_status: "done",
				transcript_json: structuredClone(fx.transcript),
				clip_analysis_json: clone(fx.ideas),
				clip_analysis_status: "done",
				clip_analysis_updated_at: String(fx.index.indexed_at),
			},
		],
		source_card_builds: clone([fx.cardBuild]),
		source_speaker_turns: clone(fx.turns),
		source_moments: clone(fx.moments),
		source_text_regions: clone(fx.textRegions),
		source_object_tags: clone(fx.objectTags),
		source_entity_tags: clone(fx.entityTags),
		source_face_embeddings: clone(fx.faces),
		source_appearance_embeddings: clone(fx.appearance),
		source_speakers: clone(fx.speakers),
		source_cards: clone(fx.cards),
		source_card_signposts: clone(fx.cardSignposts),
		clip_links: clone(fx.links),
		[RECORD_MARKS]: [],
	};
}

/** The three parts in the database, their people and voices in the store, joined to part 1's file at their starts. */
async function world(): Promise<World> {
	const { fx } = await fixture();
	const fake = accountStore();
	const identity = identityDb();
	const tables = headTables(fx);
	for (const [a, n] of [
		[PART2, 2],
		[PART3, 3],
	] as const) {
		for (const [table, rows] of Object.entries(partTables(fx, a, n))) tables[table].push(...rows);
	}
	const mem = memoryDb(tables);
	const ids = identity.db as unknown as { rpc: (fn: string, args: Rec) => unknown; from: (table: string) => unknown };
	const rows = mem.client as { from: (table: string) => unknown };
	const db = {
		rpc: (fn: string, args: Rec) => ids.rpc(fn, args),
		from: (table: string) => (table === "source_file_aliases" ? ids.from(table) : rows.from(table)),
	} as unknown as SupabaseClient;
	for (const a of [ADDRESS, PART2, PART3]) {
		const key = await storeFileKey(a.provider, a.fileId);
		const people = (list: readonly Rec[]) => list.map((c) => ({ ...structuredClone(c), id: `${key}:p:${c.cluster}`, file: key }));
		await upsert(fake, PERSON_NAMESPACE.face, people(fx.facePeople));
		await upsert(fake, PERSON_NAMESPACE.appearance, people(fx.appearancePeople));
		await upsert(
			fake,
			SPEAKER_NAMESPACE,
			[0, 1].map((voice) => ({ id: speakerId(key, voice), file: key, model: String(fx.index.speakers_model), speaker: voice, v: unit(voice, PEOPLE_DIM.face) })),
		);
	}
	assert.equal((await addAlias(db, ADDRESS, PART2, { offsetMs: START2, userId: "user_2f9" })).outcome, "joined");
	assert.equal((await addAlias(db, ADDRESS, PART3, { offsetMs: START3, userId: "user_2f9" })).outcome, "joined");
	fake.requests.length = 0;
	resetStoreBreaker();
	return { fx, fake, identity, mem, db };
}

/** Run with SOURCE_STORE_WRITE on, a store key set, and the store's requests sent to `fetch`. */
async function on<T>(fetch: StoreFetch, fn: () => Promise<T>): Promise<T> {
	const was = process.env.SOURCE_STORE_WRITE;
	process.env.SOURCE_STORE_WRITE = "1";
	try {
		return await withStore(fetch, fn);
	} finally {
		if (was === undefined) delete process.env.SOURCE_STORE_WRITE;
		else process.env.SOURCE_STORE_WRITE = was;
	}
}

const canonicalOf = (w: World): string => {
	const id = w.identity.aliases.get(aliasKey(ADDRESS))?.canonical_id;
	assert.ok(id, "part 1 names a file");
	return id;
};

/** What the store holds of the file, in id order. */
async function held(w: World, canonicalId: string): Promise<SourceRecord[]> {
	const out = await turbopufferStore({ env: ENV, fetch: w.fake.fetch }).fileRecords(canonicalId, { internal: true });
	assert.equal(out.complete, true);
	return out.items;
}

/** The records these parts' rows make, read from the world's tables, in id order. */
async function expected(w: World, canonicalId: string, parts: Array<2 | 3> = [2, 3]): Promise<SourceRecord[]> {
	const later = parts.map((n) => (n === 2 ? laterPart(w.fx, PART2, START2, 1, w.mem.tables) : laterPart(w.fx, PART3, START3, 2, w.mem.tables)));
	return splitFileRecords(await recordFile(canonicalId), [headPart(w.fx), ...later]).sort(byId);
}

const markOf = (w: World, a: Address) => w.mem.tables[RECORD_MARKS].find((m) => m.provider === a.provider && m.provider_file_id === a.fileId);

/** The console's warnings while `fn` runs. */
async function warnings<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
	const lines: string[] = [];
	const real = console.warn;
	console.warn = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};
	try {
		return { value: await fn(), lines };
	} finally {
		console.warn = real;
	}
}

test("a pass on a later part writes the whole file from every part's rows and settles every part's due mark", async () => {
	const w = await world();
	// Part 1's and part 3's passes saved rows whose writes were lost; part 2's pass now asks.
	await markRecordsDue(w.db, [ADDRESS, PART3]);
	const due = { head: markOf(w, ADDRESS)?.due_at, three: markOf(w, PART3)?.due_at };
	await on(w.fake.fetch, () => recordsAfterPass(w.db, [PART2], "part 2's index"));
	const canonical = canonicalOf(w);
	const want = await expected(w, canonical);
	assert.ok(want.length > 4000, `${want.length} records`);
	sameRecords(await held(w, canonical), want, "the store");
	// Every request named the account's own namespaces, never the shared names.
	assert.ok(sentTo.has(ns(TEXT_NAMESPACE)));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
	for (const a of [ADDRESS, PART2, PART3]) {
		const mark = markOf(w, a);
		assert.equal(mark?.due_at, null, `${a.fileId} settled`);
		assert.equal(mark?.attempts, 0);
		assert.equal(mark?.error, "a split file, written whole from 3 of its 3 part(s)");
	}
	assert.equal(markOf(w, ADDRESS)?.records_at, due.head, "records_at is when each part's rows were marked");
	assert.equal(markOf(w, PART3)?.records_at, due.three);
	// Again from any part: nothing changes.
	const again = await on(w.fake.fetch, () => writeFileRecords(w.db, PART3));
	assert.deepEqual(again, { address: PART3, outcome: "written", canonicalId: canonical, records: want.length, written: 0, removed: 0, refused: 0, parts: 3 });
});

test("a split file's refused record is named on every part's mark, and a preview from any part builds the same records and writes nothing", async () => {
	const w = await world();
	// One more joined card idea on part 1 whose hook option is longer than an idea record keeps.
	const ideas = w.mem.tables.external_media_transcripts.find((r) => r.provider_file_id === ADDRESS.fileId)?.clip_analysis_json as Rec[];
	const joined = structuredClone(ideas.find((i) => Array.isArray(i.slots)) as Rec);
	(joined.slots as Array<{ options: Rec[] }>)[0].options[0].text = "words a refusal never repeats ".repeat(25);
	ideas.push({ ...joined, title: "Joined once more" });
	const id = `${KIND_CODES.idea}:${ms(joined.start_sec)}-${ms(joined.end_sec)}:${tagOf("llm|Joined once more")}`;
	const refusals = [{ id, kind: "idea", problems: ["slots.0.options.0.text: too_big (max 600)"] }];

	// The preview, from part 3: every part's rows, nothing written, no address named.
	const writes = w.mem.writes.length;
	const calls = w.identity.calls.length;
	const preview = await previewFileRecords(w.db, PART3, { env: ENV, fetch: w.fake.fetch });
	assert.deepEqual({ ...preview, records: 0 }, { address: PART3, outcome: "built", canonicalId: canonicalOf(w), records: 0, refused: 1, refusals, parts: 3 });
	assert.equal(w.mem.writes.length, writes);
	assert.ok(w.fake.requests.every((r) => r.path === "/query"));
	assert.ok(w.identity.calls.slice(calls).every((c) => c.fn === "source_file_ids" && c.args.p_create === false));

	// The write, from part 2: the same records and refusal, and the note on every part's due mark.
	await markRecordsDue(w.db, [ADDRESS, PART3]);
	const result = await on(w.fake.fetch, () => writeFileRecords(w.db, PART2));
	assert.equal(result.records, preview.records);
	assert.deepEqual(result.refusals, refusals);
	for (const a of [ADDRESS, PART2, PART3]) {
		assert.equal(
			markOf(w, a)?.error,
			`a split file, written whole from 3 of its 3 part(s); 1 record(s) refused by the shape rules: idea ${id}: slots.0.options.0.text: too_big (max 600)`,
		);
	}
});

test("a pass naming every part writes the file once: the parts that write covered are skipped", async () => {
	const w = await world();
	await on(w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS, PART2, PART3], "a batch"));
	// One write: one id listing per kind, and each part's voices read once.
	const queries = (namespace: string) => w.fake.requests.filter((r) => r.namespace === namespace && r.path === "/query").length;
	assert.equal(queries(TEXT_NAMESPACE), RECORD_KINDS.length);
	assert.equal(queries(SPEAKER_NAMESPACE), 3);
	sameRecords(await held(w, canonicalOf(w)), await expected(w, canonicalOf(w)), "the store");
	for (const a of [ADDRESS, PART2, PART3]) assert.equal(markOf(w, a)?.due_at, null);
});

test("a failed write keeps every part due with its try counted, and the sweep writes the file once", async () => {
	const w = await world();
	await markRecordsDue(w.db, [ADDRESS, PART2]);
	let down = true;
	const flaky: StoreFetch = (url, init) =>
		down && url.endsWith(`/v2/namespaces/${ns(TEXT_NAMESPACE)}`) && init.method === "POST"
			? Promise.resolve(new Response("upstream failed", { status: 503 }))
			: w.fake.fetch(url, init);
	const { lines } = await warnings(() => on(flaky, () => recordsAfterPass(w.db, [PART3], "part 3's index")));
	assert.equal(lines.length, 1, lines.join("\n"));
	assert.match(lines[0], /^\[source-store\] records of ghl 66f2a9c4e1b7d30012ab77a3 not written \(try 1\)/);
	for (const a of [ADDRESS, PART2, PART3]) {
		const mark = markOf(w, a);
		assert.ok(mark?.due_at, `${a.fileId} still due`);
		assert.equal(mark?.attempts, 1);
		assert.match(String(mark?.error), /503/);
	}
	assert.equal(w.fake.rows(TEXT_NAMESPACE).length, 0);
	down = false;
	resetStoreBreaker();
	const later = () => Date.now() + retryDelayMs(1) + 1000;
	const swept = await on(flaky, () => sweepRecordMarks(w.db, { budgetMs: 60_000, maxFiles: 20, now: later }));
	assert.deepEqual(swept, { files: 3, written: 1, skipped: 2, failed: 0, left: 0, errors: [] });
	sameRecords(await held(w, canonicalOf(w)), await expected(w, canonicalOf(w)), "the store");
	for (const a of [ADDRESS, PART2, PART3]) assert.equal(markOf(w, a)?.due_at, null);
});

test("a re-index of one part rewrites only the records of its stretch", async () => {
	const w = await world();
	await on(w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const before = await held(w, canonical);
	for (const r of w.mem.tables.source_object_tags) if (r.provider_file_id === PART2.fileId && r.label === "microphone") r.label = "mic stand";
	for (const r of w.mem.tables.source_speaker_turns) if (r.provider_file_id === PART2.fileId) r.voice = 1 - Number(r.voice);
	const result = await on(w.fake.fetch, () => writeFileRecords(w.db, PART2));
	const after = await held(w, canonical);
	sameRecords(after, await expected(w, canonical), "the store");
	const diff = onlyInside(before, after, START2, START3);
	assert.equal(result.outcome, "written");
	assert.equal(result.written, diff.length, "only the records that changed were written");
	assert.equal(result.removed, 0);
});

test("deleting a part removes only the records of its stretch, and the file is written from the parts left", async () => {
	const w = await world();
	await on(w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS], "first"));
	const canonical = canonicalOf(w);
	const before = await held(w, canonical);
	await on(w.fake.fetch, () => recordsAddressGone(w.db, PART3, "test delete"));
	const after = await held(w, canonical);
	sameRecords(after, await expected(w, canonical, [2]), "the store");
	const diff = onlyInside(before, after, START3, Number.POSITIVE_INFINITY);
	assert.ok(diff.some((id) => !after.some((r) => r.id === id)), "part 3's own records went");
	assert.deepEqual(
		[...w.identity.aliases.keys()].sort(),
		[aliasKey(ADDRESS), aliasKey(PART2)].sort(),
	);
	assert.equal(markOf(w, PART3), undefined);
	assert.equal(markOf(w, ADDRESS)?.error, "a split file, written whole from 2 of its 2 part(s)");
	assert.equal(markNote(markOf(w, ADDRESS)?.error), "information", "the parts left were all read");
});

// ─── What the readers may trust ──────────────────────────────────────────────

/** A copy of part 1: another address at its start, joined after it, holding no rows of its own. */
const COPY = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab77c1" };

test("each part's note: every part read and nothing refused is information; a part with no rows, or a copy whose start was read from another address, keeps rows", async () => {
	const w = await world();
	assert.equal((await addAlias(w.db, ADDRESS, COPY, { offsetMs: 0, userId: "user_2f9" })).outcome, "joined");
	await markRecordsDue(w.db, [ADDRESS, PART2, PART3, COPY]);
	await on(w.fake.fetch, () => writeFileRecords(w.db, PART2));
	const whole = splitWrittenNote(3, 3);
	for (const a of [ADDRESS, PART2, PART3]) {
		assert.equal(markOf(w, a)?.error, whole, a.fileId);
		assert.equal(markNote(markOf(w, a)?.error), "information");
	}
	assert.equal(markOf(w, COPY)?.error, `${whole}; made from the rows of ghl ${ADDRESS.fileId}, the address read at its start`);
	assert.equal(markNote(markOf(w, COPY)?.error), "blocking");

	// Part 3's rows go and its address stays: the file is written from two of its three parts, and no part's note is information.
	for (const [table, rows] of Object.entries(w.mem.tables)) {
		if (table === RECORD_MARKS) continue;
		for (let i = rows.length - 1; i >= 0; i--) if (rows[i].provider === PART3.provider && rows[i].provider_file_id === PART3.fileId) rows.splice(i, 1);
	}
	await markRecordsDue(w.db, [ADDRESS, PART2, PART3]);
	const result = await on(w.fake.fetch, () => writeFileRecords(w.db, ADDRESS));
	assert.equal(result.parts, 2);
	for (const a of [ADDRESS, PART2, PART3]) {
		assert.equal(markOf(w, a)?.error, "a split file, written whole from 2 of its 3 part(s)", a.fileId);
		assert.equal(markNote(markOf(w, a)?.error), "blocking");
	}
});

/** A reach set of these addresses, as listReachableKeys makes one. */
function reachSet(files: readonly Address[]): ReachableSet {
	const key = (f: Address) => reachableKeyOf(f.provider, f.fileId);
	return {
		keys: new Map(files.map((f) => [key(f), { provider: f.provider, fileId: f.fileId, sourceId: "", via: "myfiles" as const }])),
		providers: files.map((f) => f.provider),
		fileIds: files.map((f) => f.fileId),
		truncated: false,
		names: new Map(files.map((f) => [key(f), { name: f.fileId, sourceId: "" }])),
	};
}

test("through the gate: part 1 answers from records once SOURCE_STORE_READ_SPLIT names the reader, with a split shadow before; a later part, or part 1 without its own manifest, never", async () => {
	const w = await world();
	// Part 1's own manifest, as its upload saved it: the gate trusts part 1, and only part 1, with the whole file.
	const head = w.mem.tables.external_media_transcripts.find((r) => r.provider_file_id === ADDRESS.fileId);
	assert.ok(head);
	head.parts_json = {
		version: 1,
		parts: [ADDRESS, PART2, PART3].map((a, i) => ({ fileId: a.fileId, startSec: [0, START2, START3][i] / 1000, durationSec: DURATION_SEC })),
	};
	await on(w.fake.fetch, () => recordsAfterPass(w.db, [ADDRESS, PART2, PART3], "a batch"));
	for (const a of [ADDRESS, PART2, PART3]) assert.equal(markNote(markOf(w, a)?.error), "information", a.fileId);

	const store = turbopufferStore({ env: ENV, fetch: w.fake.fetch });
	const pending: Array<() => Promise<void>> = [];
	const lines: string[] = [];
	const deps = (split: string, reached: readonly Address[] = [ADDRESS, PART2, PART3]): ReadDeps => ({
		env: { ...ENV, SOURCE_STORE_WRITE: "1", SOURCE_STORE_READ: "transcript", SOURCE_STORE_READ_SPLIT: split },
		store,
		gate: (db, userId, opts) => storeGate(db, userId, opts, { reach: async () => reachSet(reached) }),
		after: async (work) => void pending.push(work),
		log: (line) => lines.push(line),
	});
	const whole = (words: CardWord[]) => words.map((x) => [x.text, ms(x.start), ms(x.end)]);
	const plan = (file: Address) => ({
		reader: "transcript" as const,
		db: w.db,
		userId: "user_2f9",
		file,
		serves: true,
		rows: () => loadFileWords(w.db, file),
		records: wordsFromStore,
		view: { rows: whole, records: whole },
	});
	const words = await loadFileWords(w.db, ADDRESS);
	assert.ok(words.length > 100);
	resetStoreReadCounts();
	try {
		// Off (the default): rows, and after the reply the split shadow reads the records and finds them the same.
		assert.deepEqual(await readThrough(plan(ADDRESS), deps("")), words);
		assert.equal(pending.length, 1);
		await pending.shift()?.();
		assert.deepEqual(storeReadCounts(), { "transcript rows: split": 1, "transcript split shadow: same": 1 });

		// On: part 1's whole-file transcript from its segment records, to the ms; part 1 reached alone reads the whole file too.
		assert.deepEqual(whole(await readThrough(plan(ADDRESS), deps("transcript"))), whole(words));
		assert.deepEqual(whole(await readThrough(plan(ADDRESS), deps("transcript", [ADDRESS]))), whole(words));
		assert.equal(storeReadCounts()["transcript records"], 2);

		// A later part, reached with the others or alone: the gate gives it a range, and a range reads rows whatever the flag says.
		for (const reached of [[ADDRESS, PART2, PART3], [PART2]]) assert.deepEqual(await readThrough(plan(PART2), deps("transcript", reached)), []);
		assert.equal(storeReadCounts()["transcript rows: part"], 2);
		// The same flag off: the split shadow meets the range and compares nothing.
		await readThrough(plan(PART2), deps("", [PART2]));
		await pending.shift()?.();
		assert.equal(storeReadCounts()["transcript split shadow: rows only (part)"], 1);

		// Part 1 without its own manifest is not trusted with the whole file: a range, rows.
		delete head.parts_json;
		assert.deepEqual(await readThrough(plan(ADDRESS), deps("transcript")), words);
		assert.equal(storeReadCounts()["transcript rows: part"], 3);
		assert.deepEqual([pending.length, lines], [0, []]);
	} finally {
		resetStoreReadCounts();
	}
});
