/**
 * The export of existing rows to records (lib/source/store/export-records.ts,
 * scripts/export-source-records.ts):
 *
 *   - which files an export writes: one address a file, reference photos and
 *     transcripts read through an indexed address left out, files that
 *     balanced before skipped (unless --redo), only unbalanced ones with
 *     --retry, files named on the command line always;
 *   - the ledger: rows next to records built and held, balanced only when
 *     every record built is held and none refused;
 *   - the estimate from the trial's numbers, and the command line;
 *   - one file exported end to end through the records writer, over the
 *     records test's 30-minute file (test/helpers/text-store.ts for the
 *     store, test/helpers/identity-db.ts for identity): the ledger balances
 *     and is kept on the mark, so the next run skips the file; a store that
 *     fails leaves a ledger that does not balance, which --retry picks;
 *   - a refused record is named by kind, record id and rule (never its text)
 *     in the ledger and the writer's note on the mark, and the dry run
 *     (dryRunFile) prints the same and writes nothing anywhere.
 *
 * No network.
 *
 *   pnpm exec tsx --test test/source-records-export.test.ts
 */

import { ns as accountNs, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	ASSUMED_FILE_SECONDS,
	dryRunFile,
	estimateExport,
	type ExportMark,
	exportFile,
	type IndexRow,
	LEDGER_PASS_NAMES,
	LEDGER_PASSES,
	ledgerOf,
	RECORD_JSON_BYTES,
	RECORD_JSON_BYTES_PER_HOUR,
	selectExportFiles,
	type TranscriptRow,
} from "../lib/source/store/export-records";
import { storeFileKey } from "../lib/source/store/look";
import { PEOPLE_DIM, PERSON_NAMESPACE, SPEAKER_NAMESPACE, speakerId } from "../lib/source/store/people";
import { KIND_CODES, ms, RECORD_KINDS, REFUSALS_KEPT, tagOf } from "../lib/source/store/records";
import { resetStoreBreaker, type StoreFetch } from "../lib/source/store/turbopuffer";
import { RECORD_MARKS, type RecordsWrite, refusalNote } from "../lib/source/store/write";
import { ArgsError, DEFAULT_PACE, parseExportArgs } from "../scripts/source-bundles/args";
import { identityDb } from "./helpers/identity-db";
import { memoryDb } from "./helpers/look-store";
import { ADDRESS, type Fixture, fixture } from "./helpers/source-store-fixture";
import { passes, textStore as sharedTextStore } from "./helpers/text-store";


/** The namespaces the store's requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The helper's store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function textStore() {
	const store = sharedTextStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

type Rec = Record<string, unknown>;

const ENV = { TURBOPUFFER_API_KEY: "test-key" };
const AT = "2026-11-16T12:00:00.000Z";

// ─── Selection ───────────────────────────────────────────────────────────────

const idx = (provider: string, fileId: string, user = "u1", duration_sec: number | null = 600): IndexRow => ({ provider, provider_file_id: fileId, user_id: user, duration_sec });
const tr = (provider: string, fileId: string): TranscriptRow => ({ provider, provider_file_id: fileId });
const mark = (provider: string, fileId: string, ok: boolean | null, at: string | null = AT): ExportMark => ({ provider, provider_file_id: fileId, exported_at: at, export_ok: ok });

test("an export writes each file once, in a stable order, and leaves out what has no records of its own", () => {
	const index = [idx("ghl", "b"), idx("ghl", "a", "u2", null), idx("avatar", "x"), idx("ghl", "b")];
	const transcripts = [tr("ghl", "a"), tr("HighLevel", "b"), tr("box", "t1"), tr("object", "y"), tr("box", "t1")];
	const sel = selectExportFiles(index, transcripts, []);
	assert.deepEqual(
		sel.files.map((f) => [f.provider, f.fileId, f.from]),
		[
			["box", "t1", "transcript"],
			["ghl", "a", "index"],
			["ghl", "b", "index"],
		],
	);
	assert.deepEqual(sel.counts, { indexed: 2, transcriptOnly: 1, covered: 1, entities: 2, done: 0, unbalanced: 0, unowned: 0, eligible: 3 });
	assert.equal(sel.seconds, 600);
	assert.equal(sel.unknownLength, 2);
});

test("files that balanced are skipped unless --redo; --retry takes only the ones that did not; a limit cuts the rest", () => {
	const index = [idx("ghl", "a"), idx("ghl", "b"), idx("ghl", "c"), idx("ghl", "d")];
	const marks = [mark("ghl", "a", true), mark("ghl", "b", false), mark("ghl", "c", null, null)];
	const names = (s: ReturnType<typeof selectExportFiles>) => s.files.map((f) => f.fileId);
	const plain = selectExportFiles(index, [], marks);
	assert.deepEqual(names(plain), ["b", "c", "d"]);
	assert.equal(plain.counts.done, 1);
	assert.equal(plain.counts.unbalanced, 1);
	assert.deepEqual(names(selectExportFiles(index, [], marks, { redo: true })), ["a", "b", "c", "d"]);
	assert.deepEqual(names(selectExportFiles(index, [], marks, { retry: true })), ["b"]);
	assert.deepEqual(names(selectExportFiles(index, [], marks, { limit: 2 })), ["b", "c"]);
	assert.equal(selectExportFiles(index, [], marks, { limit: 2 }).counts.eligible, 3);
});

test("--user takes that user's indexed files; transcripts name no owner; --file names files whatever their marks", () => {
	const index = [idx("ghl", "a", "u1"), idx("ghl", "b", "u2")];
	const transcripts = [tr("box", "t1"), tr("ghl", "b")];
	const mine = selectExportFiles(index, transcripts, [], { user: "u1" });
	assert.deepEqual(
		mine.files.map((f) => f.fileId),
		["a"],
	);
	assert.equal(mine.counts.unowned, 1);
	assert.equal(mine.counts.covered, 1, "the other user's indexed file still covers its transcript");

	const named = selectExportFiles(index, transcripts, [mark("ghl", "a", true)], { files: [ADDRESS, { provider: "ghl", fileId: "a" }, ADDRESS] });
	assert.deepEqual(
		named.files.map((f) => [f.provider, f.fileId, f.from]),
		[
			[ADDRESS.provider, ADDRESS.fileId, "named"],
			["ghl", "a", "index"],
		],
	);
});

// ─── Ledger ──────────────────────────────────────────────────────────────────

const written = (records: number, more: Partial<RecordsWrite> = {}): RecordsWrite => ({ address: ADDRESS, outcome: "written", canonicalId: "c1", records, written: records, removed: 0, refused: 0, ...more });

test("a ledger balances when every record built is held and none was refused", () => {
	const counts = { segment: 10, frame: 20, chapter: 2, person: 3, card: 5, signpost: 4, link: 1, idea: 2 };
	const rows = {
		source_vision_index: 1,
		source_card_builds: 1,
		external_media_transcripts: 1,
		source_moments: 12,
		source_text_regions: 3,
		source_object_tags: 9,
		source_entity_tags: 0,
		source_face_embeddings: 30,
		source_appearance_embeddings: 30,
		source_speakers: 2,
		"store:face-people": 1,
		"store:appearance-people": 0,
		source_cards: 6,
		source_card_signposts: 7,
		clip_links: 1,
	};
	const held = { ...counts, file: 1 };
	const l = ledgerOf({ address: ADDRESS, rows, write: written(48), held, file: { counts }, at: AT, ms: 5 });
	assert.equal(l.ok, true, l.problems.join("; "));
	assert.deepEqual(l.passes.index, { rows: 84, built: 22, held: 22 });
	assert.deepEqual(l.passes.people, { rows: 3, built: 3, held: 3 });
	assert.deepEqual(l.passes.cards, { rows: 13, built: 9, held: 9 });
	assert.deepEqual(l.passes.ideas, { rows: null, built: 2, held: 2 });
	assert.deepEqual(l.passes.file, { rows: 2, built: 1, held: 1 });
	assert.deepEqual(l.notes, []);
	// Every record kind is in one pass.
	assert.deepEqual(LEDGER_PASS_NAMES.flatMap((n) => [...LEDGER_PASSES[n].kinds]).sort(), [...RECORD_KINDS].sort());

	// A record built and not held, one refused, a count that disagrees, a failed write.
	const short = ledgerOf({ address: ADDRESS, rows, write: written(48, { refused: 1 }), held: { ...held, frame: 19 }, file: { counts }, at: AT, ms: 5 });
	assert.equal(short.ok, false);
	assert.deepEqual(short.problems, ["1 record(s) refused by the shape rules", "frame: 20 built, 19 held"]);
	assert.match(ledgerOf({ address: ADDRESS, rows, write: written(47), held, file: { counts }, at: AT, ms: 5 }).problems.join(), /counts 48 records; the writer built 47/);
	const failed = ledgerOf({ address: ADDRESS, rows, write: { ...written(0), outcome: "failed", error: "store down" }, held: {}, file: null, at: AT, ms: 5 });
	assert.deepEqual([failed.ok, failed.problems], [false, ["the write failed: store down"]]);
	assert.equal(ledgerOf({ address: ADDRESS, rows, write: written(5), held: {}, file: null, at: AT, ms: 5 }).ok, false, "no file record after a write");

	// Skipped by the writer: nothing to balance. Rows that made no record: a note.
	const skipped = ledgerOf({ address: ADDRESS, rows, write: { ...written(0), outcome: "skipped" }, held: {}, file: null, at: AT, ms: 1 });
	assert.equal(skipped.ok, true);
	const noLinks = ledgerOf({ address: ADDRESS, rows: { ...rows, clip_links: 4 }, write: written(47), held: { ...held, link: 0 }, file: { counts: { ...counts, link: 0 } }, at: AT, ms: 5 });
	assert.equal(noLinks.ok, true);
	assert.deepEqual(noLinks.notes, ["links: 4 row(s) made no record"]);
});

// ─── Estimate and command line ───────────────────────────────────────────────

test("the estimate follows the trial's numbers", () => {
	const hour = estimateExport({ files: [{ provider: "p", fileId: "f", from: "index", seconds: 3600 }], seconds: 3600, unknownLength: 0 }, 4);
	assert.equal(hour.records, Math.round(RECORD_JSON_BYTES_PER_HOUR / RECORD_JSON_BYTES));
	assert.equal(hour.billedBytes, RECORD_JSON_BYTES_PER_HOUR / 2);
	assert.ok(Math.abs(hour.writeDollars - 0.00585) < 1e-9);
	assert.ok(Math.abs(hour.keepDollarsPerMonth - 0.00096525) < 1e-9);
	assert.equal(hour.minutes, 0.25);
	const many = estimateExport({ files: Array.from({ length: 1100 }, (_, i) => ({ provider: "p", fileId: String(i), from: "index" as const, seconds: null })), seconds: 0, unknownLength: 1100 }, 4);
	assert.equal(many.minutes, 275);
	assert.equal(many.hours, (1100 * ASSUMED_FILE_SECONDS) / 3600);
	assert.ok(many.dbRequestsPerSecond < 3);
});

test("the export's command line", () => {
	assert.deepEqual(parseExportArgs(["--list"]), { mode: "list", limit: null, pace: DEFAULT_PACE, user: null, files: [], redo: false, retry: false, maxMinutes: null });
	assert.deepEqual(parseExportArgs(["--go", "--limit", "50", "--pace", "2.5", "--max-minutes", "90", "--retry"]), {
		mode: "go",
		limit: 50,
		pace: 2.5,
		user: null,
		files: [],
		redo: false,
		retry: true,
		maxMinutes: 90,
	});
	assert.deepEqual(parseExportArgs(["--dry-run", "--file", "ghl:66f2", "--file", "SharedStorage:user_2f9/my-files/talk.mp4"]).files, [
		{ provider: "ghl", fileId: "66f2" },
		{ provider: "SharedStorage", fileId: "user_2f9/my-files/talk.mp4" },
	]);
	for (const bad of [
		[],
		["--list", "--go"],
		["--go"],
		["--go", "--limit", "0"],
		["--go", "--limit", "5", "--pace", "31"],
		["--list", "--redo", "--retry"],
		["--list", "--user", "u", "--file", "a:b"],
		["--list", "--file", "nocolon"],
		["--list", "--everything"],
	]) {
		assert.throws(() => parseExportArgs(bad), ArgsError, bad.join(" "));
	}
});

// ─── One file, end to end ────────────────────────────────────────────────────

const clone = <T>(rows: readonly T[]): T[] => rows.map((r) => structuredClone(r));

function tablesOf(fx: Fixture): Record<string, Rec[]> {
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

/** The fixture's file in the database and its people in the store, as the writer test sets it up; counts answered from the store's rows. */
async function world() {
	resetStoreBreaker();
	const { fx } = await fixture();
	const fake = textStore();
	const identity = identityDb();
	const mem = memoryDb(tablesOf(fx));
	const ids = identity.db as unknown as { rpc: (fn: string, args: Rec) => unknown; from: (table: string) => unknown };
	const rows = mem.client as { from: (table: string) => unknown };
	const db = {
		rpc: (fn: string, args: Rec) => ids.rpc(fn, args),
		from: (table: string) => (table === "source_file_aliases" ? ids.from(table) : rows.from(table)),
	} as unknown as SupabaseClient;
	const fetch: StoreFetch = async (url, init) => {
		const body = init.body ? (JSON.parse(String(init.body)) as Rec) : {};
		if (body.aggregate_by) {
			// By the name the code gave: the account's prefix is left off, as the stand-in keeps its rows.
			const ns = /\/v2\/namespaces\/(?:a[0-9a-f]{24}-)?([^/?]+)/.exec(url)?.[1] ?? "";
			if (!fake.namespaces().includes(ns)) return new Response("namespace not found", { status: 404 });
			return new Response(JSON.stringify({ aggregations: { n: fake.rows(ns).filter((r) => passes(r, body.filters)).length } }), { status: 200 });
		}
		return fake.fetch(url, init);
	};
	const upsert = (namespace: string, list: Rec[]) =>
		fake.fetch(`https://aws-us-east-1.turbopuffer.com/v2/namespaces/${accountNs(namespace)}`, { method: "POST", body: JSON.stringify({ upsert_rows: list }) });
	const key = await storeFileKey(ADDRESS.provider, ADDRESS.fileId);
	await upsert(PERSON_NAMESPACE.face, clone(fx.facePeople));
	await upsert(PERSON_NAMESPACE.appearance, clone(fx.appearancePeople));
	await upsert(
		SPEAKER_NAMESPACE,
		[0, 1].map((voice) => ({ id: speakerId(key, voice), file: key, model: String(fx.index.speakers_model), speaker: voice, v: Array.from({ length: PEOPLE_DIM.face }, (_, i) => (i === voice ? 1 : 0)) })),
	);
	return { fx, fake, mem, db, fetch, identity };
}

/** Text a refusal must never repeat. */
const UNSAID = "words a refusal never repeats ";

/**
 * One more joined card idea in the file's clip_analysis_json whose hook
 * option is longer than an idea record keeps (lib/cards/ideas.ts saves a
 * span's words uncut); its record id after the file key.
 */
function addLongOption(w: Awaited<ReturnType<typeof world>>): string {
	const ideas = w.mem.tables.external_media_transcripts[0].clip_analysis_json as Rec[];
	const joined = structuredClone(ideas.find((i) => Array.isArray(i.slots)) as Rec);
	const title = "Question and answer on pricing, joined again";
	(joined.slots as Array<{ options: Rec[] }>)[0].options[0].text = UNSAID.repeat(25);
	ideas.push({ ...joined, title });
	return `${KIND_CODES.idea}:${ms(joined.start_sec)}-${ms(joined.end_sec)}:${tagOf(`llm|${title}`)}`;
}

const LONG_OPTION = "slots.0.options.0.text: too_big (max 600)";

test("one file exported through the records writer: the ledger balances, is kept on the mark, and the next run skips the file", async () => {
	const w = await world();
	const ledger = await exportFile(w.db, ADDRESS, { env: ENV, fetch: w.fetch, now: () => Date.parse(AT) });
	assert.equal(ledger.outcome, "written");
	assert.equal(ledger.ok, true, [...ledger.problems, ...ledger.notes].join("; "));
	assert.ok(ledger.canonicalId);
	assert.equal(ledger.write.refused, 0);
	assert.equal(ledger.write.records, ledger.write.written, "a first export writes every record");
	// Written to, and counted in, the account's own namespaces, never the shared names.
	assert.ok(sentTo.has(accountNs("source-text-v1")) && sentTo.has(accountNs(PERSON_NAMESPACE.face)));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
	const total = LEDGER_PASS_NAMES.reduce((s, n) => s + ledger.passes[n].held, 0);
	assert.equal(total, ledger.write.records);
	assert.equal(
		ledger.passes.index.rows,
		w.fx.moments.length + w.fx.textRegions.length + w.fx.objectTags.length + w.fx.entityTags.length + w.fx.faces.length + w.fx.appearance.length,
	);
	assert.equal(ledger.passes.people.rows, w.fx.speakers.length + w.fx.facePeople.length + w.fx.appearancePeople.length);
	assert.equal(ledger.passes.transcript.rows, 1);
	assert.ok(ledger.passes.transcript.held > 0 && ledger.passes.cards.held > 0 && ledger.passes.links.held > 0 && ledger.passes.ideas.held > 0);

	const m = w.mem.tables[RECORD_MARKS].find((r) => r.provider === ADDRESS.provider && r.provider_file_id === ADDRESS.fileId);
	assert.ok(m);
	assert.equal(m.exported_at, AT);
	assert.equal(m.export_ok, true);
	assert.deepEqual(m.export_ledger, ledger);
	assert.equal(m.due_at, null, "the writer settled the mark");

	const marks = w.mem.tables[RECORD_MARKS] as unknown as ExportMark[];
	const index = w.mem.tables.source_vision_index as unknown as IndexRow[];
	const transcripts = w.mem.tables.external_media_transcripts as unknown as TranscriptRow[];
	const next = selectExportFiles(index, transcripts, marks);
	assert.deepEqual(next.files, []);
	assert.equal(next.counts.done, 1);

	// Again: nothing changes, and it still balances.
	const again = await exportFile(w.db, ADDRESS, { env: ENV, fetch: w.fetch });
	assert.equal(again.ok, true);
	assert.equal(again.write.written, 0);
	assert.equal(again.write.removed, 0);
});

test("a store that fails leaves a ledger that does not balance, which --retry picks", async () => {
	const w = await world();
	w.fake.failNext(1000);
	const ledger = await exportFile(w.db, ADDRESS, { env: ENV, fetch: w.fetch });
	assert.equal(ledger.outcome, "failed");
	assert.equal(ledger.ok, false);
	assert.match(ledger.problems[0], /^the write failed: /);
	const m = w.mem.tables[RECORD_MARKS][0];
	assert.equal(m.export_ok, false);
	assert.ok(m.due_at, "the writer left the file due for the sweep");
	const marks = w.mem.tables[RECORD_MARKS] as unknown as ExportMark[];
	const index = w.mem.tables.source_vision_index as unknown as IndexRow[];
	assert.deepEqual(
		selectExportFiles(index, [], marks, { retry: true }).files.map((f) => f.fileId),
		[ADDRESS.fileId],
	);
	assert.deepEqual(selectExportFiles(index, [], marks).files.length, 1, "a file that did not balance is written again by a plain run too");
});

// ─── Refused records: which, and why ─────────────────────────────────────────

test("a refused record is named in the ledger and in the writer's note on the mark by kind, record id and rule, never by its text", async () => {
	const w = await world();
	const id = addLongOption(w);
	const ledger = await exportFile(w.db, ADDRESS, { env: ENV, fetch: w.fetch, now: () => Date.parse(AT) });
	const named = `1 record(s) refused by the shape rules: idea ${id}: ${LONG_OPTION}`;
	assert.equal(ledger.outcome, "written");
	assert.equal(ledger.ok, false);
	assert.equal(ledger.write.refused, 1);
	assert.deepEqual(ledger.write.refusals, [{ id, kind: "idea", problems: [LONG_OPTION] }]);
	assert.equal(ledger.problems[0], named);
	assert.ok(ledger.passes.ideas.held > 0, "the file's other ideas went in");

	// The live writer's note, kept on the mark (error), and the ledger beside it.
	const m = w.mem.tables[RECORD_MARKS].find((r) => r.provider === ADDRESS.provider && r.provider_file_id === ADDRESS.fileId);
	assert.ok(m);
	assert.equal(m.error, named);
	assert.deepEqual(m.export_ledger, ledger);
	assert.ok(!JSON.stringify(m).includes("never repeats"), "no text of the refused record on the mark");
	assert.ok(!JSON.stringify(m).includes("joined again"), "no title either: the id holds a hash of it");

	// A ledger keeps at most REFUSALS_KEPT; a note is cut to 500 characters.
	const many = Array.from({ length: 9 }, (_, i) => ({ id: `ix:${i}000-${i}500:0123456789`, kind: "idea", problems: [LONG_OPTION, "said: too_big (max 20000)"] }));
	const capped = ledgerOf({ address: ADDRESS, rows: {}, write: { ...written(10, { refused: 9 }), refusals: many }, held: {}, file: null, at: AT, ms: 1 });
	assert.equal(capped.write.refusals?.length, REFUSALS_KEPT);
	const note = refusalNote(9, many.slice(0, REFUSALS_KEPT));
	assert.ok(note.startsWith("9 record(s) refused by the shape rules: idea ix:0000-0500:0123456789: "));
	assert.ok(note.length <= 500);
	assert.equal(ledgerOf({ address: ADDRESS, rows: {}, write: written(1), held: {}, file: null, at: AT, ms: 1 }).write.refusals, undefined, "no refusals, no field");
});

test("a dry run prints the refused records a write would make, by kind, record id and rule, and writes nothing anywhere", async () => {
	const w = await world();
	const id = addLongOption(w);
	const file = { ...ADDRESS, from: "named" as const, seconds: null };
	// Bundles on: the dry run still never reaches them.
	const env = { ...ENV, SOURCE_BUNDLE_WRITE: "1" };
	const writes = () => w.mem.writes.length;
	const storeWrites = () => w.fake.requests.filter((r) => r.path !== "/query").length;

	const before = { db: writes(), store: storeWrites(), calls: w.identity.calls.length };
	const lines = await dryRunFile(w.db, file, { env, fetch: w.fetch });
	assert.match(lines[0], new RegExp(`^ {2}${ADDRESS.provider} ${ADDRESS.fileId} \\(named\\): .*vision_index 1`));
	assert.match(lines[1], /^ {4}records: \d+ built, 1 refused by the shape rules; no address names the file yet \(a write would name it\)$/);
	assert.deepEqual(lines.slice(2), [`      refused idea ${id}: ${LONG_OPTION}`]);
	assert.ok(!lines.join("\n").includes("never repeats"));
	// Nothing written: no row (marks, ledger, identity), no store write or removal, no new name for the address.
	assert.equal(writes(), before.db);
	assert.equal(storeWrites(), before.store);
	assert.deepEqual(
		w.identity.calls.slice(before.calls).map((c) => [c.fn, c.args.p_create]),
		[["source_file_ids", false]],
	);
	assert.equal(w.identity.aliases.size, 0);
	assert.equal(w.mem.tables[RECORD_MARKS].length, 0);

	// The write refuses the same record under the same id (an id after the file key does not depend on the canonical id).
	const builtBefore = Number(/records: (\d+) built/.exec(lines[1])?.[1]);
	const ledger = await exportFile(w.db, ADDRESS, { env: ENV, fetch: w.fetch });
	assert.deepEqual(ledger.write.refusals, [{ id, kind: "idea", problems: [LONG_OPTION] }]);
	assert.equal(ledger.write.records + ledger.write.refused, builtBefore);

	// Again, now that the address is named: the same lines without the note, and still nothing written.
	const after = { db: writes(), store: storeWrites(), calls: w.identity.calls.length, marks: structuredClone(w.mem.tables[RECORD_MARKS]) };
	const again = await dryRunFile(w.db, file, { env, fetch: w.fetch });
	assert.equal(again[1], `    records: ${builtBefore} built, 1 refused by the shape rules`);
	assert.deepEqual(again.slice(2), lines.slice(2));
	assert.equal(writes(), after.db);
	assert.equal(storeWrites(), after.store);
	assert.deepEqual(w.mem.tables[RECORD_MARKS], after.marks);
	assert.ok(w.identity.calls.slice(after.calls).every((c) => c.fn === "source_file_ids" && c.args.p_create === false));

	// A read that fails is a line, not a throw.
	w.fake.failNext(1000);
	const down = await dryRunFile(w.db, file, { env, fetch: w.fetch });
	assert.match(down.at(-1) ?? "", /^ {4}records not built: /);
	assert.equal(writes(), after.db);
});
