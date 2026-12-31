import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	TRANSCRIBE_CHUNK_OVERLAP_SEC,
	chunkTargetKey,
	finalTranscriptFromChunks,
	loadTranscribeResume,
	mergeSavedWords,
	persistTranscribeJob,
	savedTranscriptPlan,
	sentSkippedSavedWords,
	transcriptProbeColumns,
	transcriptProbeOf,
} from "../lib/fleet/transcribe-persist";
import {
	CHUNK_OVERLAP_SEC,
	chunkPlan,
	chunkSaveResult,
	mergeParts,
	previewResult,
} from "../workers/transcribe/src/merge.mjs";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

type Row = Record<string, unknown>;
type Client = Parameters<typeof persistTranscribeJob>[0];
type Word = { text: string; start: number; end: number };
interface Op {
	table: string;
	op: "select" | "upsert" | "update" | "delete";
	columns?: string;
	payload?: Row;
	at: number;
}

/** PostgREST's `alias:column->key->0` select, evaluated on one stored row. */
function project(row: Row, columns: string): Row {
	if (columns.trim() === "*") return structuredClone(row);
	const out: Row = {};
	for (const raw of columns.split(",")) {
		const item = raw.trim();
		if (!item) continue;
		const colon = item.indexOf(":");
		const expr = colon >= 0 ? item.slice(colon + 1) : item;
		const path = expr.split("->");
		const alias = colon >= 0 ? item.slice(0, colon) : path[path.length - 1];
		let value: unknown = row[path[0]];
		for (const step of path.slice(1)) {
			if (value == null || typeof value !== "object") {
				value = null;
				break;
			}
			value = /^\d+$/.test(step)
				? Array.isArray(value)
					? value[Number(step)]
					: null
				: Array.isArray(value)
					? null
					: (value as Row)[step];
		}
		out[alias] = value === undefined ? null : structuredClone(value);
	}
	return out;
}

/** A PostgREST stand-in: filters, order, maybeSingle, upsert, update, delete, a log, and failures on demand. */
function fakeDb(seed: Record<string, Row[]>, fail: Partial<Record<Op["op"], string>> = {}) {
	const tables: Record<string, Row[]> = {};
	for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => structuredClone(r));
	const ops: Op[] = [];
	let seq = 0;
	const from = (table: string) => {
		let op: Op["op"] = "select";
		let columns = "*";
		let payload: Row = {};
		let conflict: string[] = [];
		let single = false;
		let orderKey: string | null = null;
		let ascending = true;
		const preds: Array<(r: Row) => boolean> = [];
		const b: Record<string, unknown> = {};
		b.select = (cols: string) => {
			if (op === "select") columns = cols;
			return b;
		};
		b.eq = (k: string, v: unknown) => {
			preds.push((r) => r[k] === v);
			return b;
		};
		b.gte = (k: string, v: number) => {
			preds.push((r) => Number(r[k]) >= v);
			return b;
		};
		b.lte = (k: string, v: number) => {
			preds.push((r) => Number(r[k]) <= v);
			return b;
		};
		b.order = (k: string, o?: { ascending?: boolean }) => {
			orderKey = k;
			ascending = o?.ascending !== false;
			return b;
		};
		b.maybeSingle = () => {
			single = true;
			return b;
		};
		b.upsert = (row: Row, o?: { onConflict?: string }) => {
			op = "upsert";
			payload = row;
			conflict = (o?.onConflict ?? "").split(",").filter(Boolean);
			return b;
		};
		b.update = (row: Row) => {
			op = "update";
			payload = row;
			return b;
		};
		b.delete = () => {
			op = "delete";
			return b;
		};
		const run = () => {
			ops.push({ table, op, ...(op === "select" ? { columns } : { payload: structuredClone(payload) }), at: seq++ });
			if (fail[op] === table) return { data: null, error: { message: `${op} ${table} failed` } };
			tables[table] ??= [];
			const rows = tables[table];
			const hits = rows.filter((r) => preds.every((p) => p(r)));
			if (op === "select") {
				const key = orderKey;
				const sorted = key
					? [...hits].sort((x, y) => (Number(x[key]) - Number(y[key])) * (ascending ? 1 : -1))
					: hits;
				const data = sorted.map((r) => project(r, columns));
				return { data: single ? (data[0] ?? null) : data, error: null };
			}
			if (op === "upsert") {
				const hit = rows.find((r) => conflict.every((k) => r[k] === payload[k]));
				if (hit) Object.assign(hit, structuredClone(payload));
				else rows.push(structuredClone(payload));
				return { data: null, error: null };
			}
			if (op === "update") {
				for (const r of hits) Object.assign(r, structuredClone(payload));
				return { data: null, error: null };
			}
			tables[table] = rows.filter((r) => !hits.includes(r));
			return { data: null, error: null };
		};
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable
		b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
			Promise.resolve().then(run).then(ok, bad);
		return b;
	};
	return { client: { from } as unknown as Client, tables, ops };
}

/** True when a select list fetches a whole words list or transcript body rather than a jsonb path into it. */
function readsWords(columns: string | undefined): boolean {
	return (columns ?? "")
		.split(",")
		.map((item) => item.trim().split(":").pop() ?? "")
		.some((expr) => expr === "*" || expr === "words" || expr === "transcript_json" || expr === "transcript_text");
}

// A 46-chunk file: 60 s chunks every 50 s, one word every two seconds, so
// each chunk's first 10 s repeat the previous chunk's last 10 s.
const DURATION = 2300;
const PLAN: Array<{ startSec: number; seconds: number }> = chunkPlan(DURATION);
const CHUNKS = PLAN.length;

function localWords(i: number): Word[] {
	const out: Word[] = [];
	for (let t = 1; t + 0.5 <= PLAN[i].seconds; t += 2) {
		out.push({ text: `w${PLAN[i].startSec + t}`, start: t, end: t + 0.5 });
	}
	return out;
}
const pieces = (from: number, to: number) =>
	PLAN.slice(from, to).map((s, k) => ({ startSec: s.startSec, words: localWords(from + k) }));
/** What a worker stores: mergeParts over its pieces (a light resume adds an empty first piece). */
const workerDoc = (from: number, to: number) =>
	mergeParts([...(from > 0 ? [{ startSec: 0, words: [] }] : []), ...pieces(from, to)], null, "en");
const doneResult = (from: number) => {
	const doc = workerDoc(from, CHUNKS);
	return { ...previewResult(doc), transcript: doc };
};
/** The transcript a worker that never stopped would store. */
const FULL = mergeParts(pieces(0, CHUNKS), null, "en");

const ARGS = { provider: "HighLevel", fileId: "f-46", name: "talk.mp4" };
const TARGET = { table: "external_media_transcripts", match: { provider: "HighLevel", provider_file_id: "f-46" } };
const KEY = chunkTargetKey(TARGET);
const chunkRow = (i: number) => ({
	...KEY,
	chunk_index: i,
	start_sec: PLAN[i].startSec,
	words: localWords(i),
	language: "en",
});
const rowsFor = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => chunkRow(from + k));
const transcriptRow = (extra: Row = {}) => ({
	provider: "HighLevel",
	provider_file_id: "f-46",
	filename: "talk.mp4",
	transcript_status: "processing",
	transcript_chunks_done: 0,
	transcript_attempts: 1,
	created_by: null,
	...extra,
});
/** A body a Salad save wrote: the merged words with chunks_done. */
const saladBody = (chunksDone: number) => ({
	...workerDoc(0, chunksDone),
	chunks_done: chunksDone,
	chunks_total: CHUNKS,
});
const job = (status: "running" | "done" | "error", result: unknown) => ({
	tool: "source_transcribe",
	userId: "11111111-1111-4111-8111-111111111111",
	args: ARGS,
	status,
	result,
});
const stored = (db: ReturnType<typeof fakeDb>) =>
	db.tables.external_media_transcripts[0] as Row & { transcript_json?: { words?: Word[]; chunks_done?: number } };

test("the fixture is a 46-chunk file and the worker's own merge has every word once", () => {
	assert.equal(CHUNKS, 46);
	const starts = FULL.words.map((w: Word) => w.start);
	assert.equal(new Set(starts).size, starts.length);
	assert.equal(starts[0], 1);
	assert.equal(TRANSCRIBE_CHUNK_OVERLAP_SEC, CHUNK_OVERLAP_SEC, "the seam uses the worker's chunk overlap");
});

test("resume for a 46-chunk target reads no words: two jsonb paths and the chunk indexes", async () => {
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_json: saladBody(10), transcript_chunks_done: 20 })],
		transcribe_chunks: rowsFor(0, 20),
	});
	const resume = await loadTranscribeResume(db.client, "source_transcribe", ARGS);
	assert.deepEqual(resume, { chunksDone: 20, transcript: { words: [] } });
	const selects = db.ops.filter((o) => o.op === "select");
	assert.equal(selects.length, 2);
	for (const s of selects) assert.equal(readsWords(s.columns), false, `${s.table}: ${s.columns}`);
	assert.equal(selects[0].table, "external_media_transcripts");
	assert.equal(selects[0].columns, transcriptProbeColumns());
	assert.match(selects[0].columns ?? "", /transcript_json->chunks_done/);
	assert.deepEqual(
		selects.filter((s) => s.table === "transcribe_chunks").map((s) => s.columns),
		["chunk_index"],
	);
	assert.equal(db.ops.some((o) => o.op !== "select"), false, "a resume never writes");

	// Every chunk saved as a row and no body yet: all 46.
	const rowsOnly = fakeDb({ external_media_transcripts: [transcriptRow()], transcribe_chunks: rowsFor(0, CHUNKS) });
	assert.deepEqual(await loadTranscribeResume(rowsOnly.client, "source_transcribe", ARGS), {
		chunksDone: 46,
		transcript: { words: [] },
	});
	for (const s of rowsOnly.ops) assert.equal(readsWords(s.columns), false);
});

test("an old-style body-only transcript still resumes at its chunks_done", async () => {
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_json: saladBody(12), transcript_chunks_done: 12 })],
	});
	assert.deepEqual(await loadTranscribeResume(db.client, "source_transcribe", ARGS), {
		chunksDone: 12,
		transcript: { words: [] },
	});
	// library_items reads the same two paths.
	const project = fakeDb({
		library_items: [{ id: "i1", library_id: "p1", transcript_status: "processing", transcript_json: saladBody(3) }],
	});
	assert.deepEqual(
		await loadTranscribeResume(project.client, "project_transcribe", { itemId: "i1", projectId: "p1" }),
		{ chunksDone: 3, transcript: { words: [] } },
	);
});

test("a done target, or nothing saved, gives no resume", async () => {
	const done = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_status: "done", transcript_json: saladBody(12) })],
		transcribe_chunks: rowsFor(0, 12),
	});
	assert.equal(await loadTranscribeResume(done.client, "source_transcribe", ARGS), null);
	assert.equal(done.ops.length, 1, "a done row stops before the chunk rows are read");
	const empty = fakeDb({});
	assert.equal(await loadTranscribeResume(empty.client, "source_transcribe", ARGS), null);
	// A gap at chunk 0 means nothing usable is saved.
	const gap = fakeDb({ external_media_transcripts: [transcriptRow()], transcribe_chunks: rowsFor(1, 9) });
	assert.equal(await loadTranscribeResume(gap.client, "source_transcribe", ARGS), null);
	assert.equal(await loadTranscribeResume(empty.client, "source_transcribe", {}), null);
});

test("a tab's partial (no chunks_done in the body) is not resumed past: the worker starts over", async () => {
	const tabBody = { model: "whisper-base", language: "en", text: "x", words: workerDoc(0, 7).words, duration_sec: null };
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_json: tabBody, transcript_chunks_done: 7 })],
	});
	assert.equal(await loadTranscribeResume(db.client, "source_transcribe", ARGS), null);
});

test("the saved prefix: a Salad body's reach, then chunk rows without a gap", () => {
	const probe = (bodyChunksDone: number, bodyFirstStart: number | null = 1) => ({
		status: "processing",
		bodyChunksDone,
		bodyFirstStart,
	});
	assert.deepEqual(savedTranscriptPlan(probe(10), [8, 9, 10, 11, 13]), {
		bodyReach: 10,
		rowIndexes: [10, 11],
		chunksDone: 12,
	});
	assert.deepEqual(savedTranscriptPlan(probe(10), [11, 12]), { bodyReach: 10, rowIndexes: [], chunksDone: 10 });
	assert.deepEqual(savedTranscriptPlan(probe(0, null), [2, 0, 1, 1]), {
		bodyReach: 0,
		rowIndexes: [0, 1, 2],
		chunksDone: 3,
	});
	// chunks_done with no first word is not trusted as a body.
	assert.deepEqual(savedTranscriptPlan(probe(5, null), []), { bodyReach: 0, rowIndexes: [], chunksDone: 0 });
	assert.deepEqual(
		transcriptProbeOf({ transcript_status: "failed", body_chunks_done: "4", body_first_word: { text: "a", start: 2, end: 2.5 } }),
		{ status: "failed", bodyChunksDone: 4, bodyFirstStart: 2 },
	);
	assert.deepEqual(transcriptProbeOf(null), { status: null, bodyChunksDone: 0, bodyFirstStart: null });
	assert.deepEqual(transcriptProbeOf({ body_chunks_done: 2.5, body_first_word: { text: " ", start: 0, end: 1 } }), {
		status: null,
		bodyChunksDone: 0,
		bodyFirstStart: null,
	});
	assert.equal(
		transcriptProbeColumns("created_by, transcript_attempts"),
		"created_by, transcript_attempts, transcript_status, body_chunks_done:transcript_json->chunks_done, body_first_word:transcript_json->words->0",
	);
});

test("a done result whose words start at chunk 30 merges with rows 0-29, one copy of each seam word", () => {
	const done = workerDoc(30, CHUNKS);
	assert.equal(done.words[0].start, 30 * 50 + 1, "the resumed worker's words start at chunk 30");
	const merged = finalTranscriptFromChunks(null, rowsFor(0, 30), done);
	assert.deepEqual(merged, FULL, "the same transcript a worker that never stopped stores");
	// Chunk 29's last seconds and chunk 30's first are the same words: each appears once.
	const seam = merged.words?.filter((w) => {
		const s = (w as Word).start;
		return s > 1495 && s < 1515;
	});
	assert.deepEqual(
		seam?.map((w) => (w as Word).text),
		["w1497", "w1499", "w1501", "w1503", "w1505", "w1507", "w1509", "w1511", "w1513"],
	);
	// The stored body plus the rows after it gives the same answer.
	const body = saladBody(18);
	const fromBody = finalTranscriptFromChunks(
		{ chunksDone: 18, words: body.words as Word[] },
		rowsFor(18, 30),
		done,
	);
	assert.deepEqual(fromBody.words, FULL.words);
	// The worker sent nothing new (every slice was saved): the saved words are the transcript.
	const empty = mergeParts([{ startSec: 0, words: [] }], null, "en");
	const fromRows = finalTranscriptFromChunks(null, rowsFor(0, CHUNKS), empty);
	assert.deepEqual(fromRows.words, FULL.words);
	assert.equal(fromRows.duration_sec, FULL.duration_sec);
});

test("the seam: saved words past the sent words' first chunk overlap do not shadow them", () => {
	const saved: Word[] = [
		{ text: "a", start: 1, end: 1.5 },
		{ text: "b", start: 1505, end: 1505.5 },
		{ text: "stale", start: 1530, end: 1530.5 },
	];
	const sent: Word[] = [
		{ text: "b2", start: 1505.1, end: 1505.6 },
		{ text: "c", start: 1520, end: 1520.5 },
		{ text: "d", start: 1530, end: 1530.4 },
	];
	assert.deepEqual(
		mergeSavedWords(saved, sent).map((w) => w.text),
		["a", "b", "c", "d"],
	);
	assert.equal(sentSkippedSavedWords(1, sent), true);
	assert.equal(sentSkippedSavedWords(1505, sent), false, "within the overlap tolerance");
	assert.equal(sentSkippedSavedWords(null, sent), false);
	assert.equal(sentSkippedSavedWords(3, []), true, "saved words and nothing sent");
});

test("done after a light resume: the stored transcript is whole, then the chunk rows go", async () => {
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_chunks_done: 30 })],
		transcribe_chunks: [...rowsFor(0, CHUNKS), { ...chunkRow(3), target_key: '{"provider":"HighLevel","provider_file_id":"other"}' }],
	});
	const written = await persistTranscribeJob(db.client, job("done", doneResult(30)));
	assert.deepEqual(stored(db).transcript_json, FULL);
	assert.equal(stored(db).transcript_text, FULL.text);
	assert.equal(stored(db).transcript_status, "done");
	assert.deepEqual(written, FULL, "the route builds the job's preview from this");
	assert.equal(written?.words?.length, FULL.words.length);
	const write = db.ops.find((o) => o.op === "upsert" && o.table === "external_media_transcripts");
	const drop = db.ops.find((o) => o.op === "delete" && o.table === "transcribe_chunks");
	assert.ok(write && drop && write.at < drop.at, "rows are deleted only after the merged row is written");
	assert.deepEqual(
		db.tables.transcribe_chunks.map((r) => r.target_key),
		['{"provider":"HighLevel","provider_file_id":"other"}'],
		"another file's rows stay",
	);
	// One read of the rows' words; the transcript row only through the probe.
	const wordReads = db.ops.filter((o) => o.op === "select" && readsWords(o.columns));
	assert.deepEqual(
		wordReads.map((o) => `${o.table}:${o.columns}`),
		["transcribe_chunks:chunk_index, start_sec, words"],
	);
});

test("a finish that comes again, its first answer lost, keeps the words in front that the first one put there", async () => {
	const half = () => fakeDb({ external_media_transcripts: [transcriptRow({ transcript_chunks_done: 30 })], transcribe_chunks: rowsFor(0, 30) });
	const db = half();
	for (const time of ["first", "second", "third"]) {
		assert.deepEqual(await persistTranscribeJob(db.client, job("done", doneResult(30))), FULL, time);
		assert.deepEqual([stored(db).transcript_json, stored(db).transcript_text, stored(db).transcript_status], [FULL, FULL.text, "done"], time);
		assert.equal(db.tables.transcribe_chunks.length, 0);
	}
	// The first one ends while the second reads: before it looks for the saved pieces, before it reads their words, and
	// after it read the words that the file has of an older save, which reach up to the pieces.
	const older = () => fakeDb({ external_media_transcripts: [transcriptRow({ transcript_chunks_done: 20, transcript_json: saladBody(20) })], transcribe_chunks: rowsFor(20, 30) });
	for (const [start, looks] of [[half, 1], [half, 2], [older, 1]] as const) {
		const both = start();
		let left: number = looks;
		const client = {
			from: (table: string) => {
				if (table === "transcribe_chunks" && --left === 0) {
					both.tables.transcribe_chunks.length = 0;
					Object.assign(stored(both), { transcript_status: "done", transcript_json: structuredClone(FULL) });
				}
				return (both.client as unknown as { from: (t: string) => unknown }).from(table);
			},
		} as unknown as Client;
		assert.deepEqual(await persistTranscribeJob(client, job("done", doneResult(30))), FULL);
		assert.deepEqual(stored(both).transcript_json, FULL);
		assert.ok(left <= 0);
	}
	// The whole file made again by another machine: what it sent, not the older words.
	const again = fakeDb({ external_media_transcripts: [transcriptRow({ transcript_status: "done", transcript_json: { ...FULL, words: [{ text: "um", start: 0.9, end: 1 }, ...FULL.words] } })], transcribe_chunks: [] });
	await persistTranscribeJob(again.client, job("done", doneResult(0)));
	assert.deepEqual(stored(again).transcript_json, FULL);
});

test("a failed transcript write keeps the chunk rows", async () => {
	const db = fakeDb(
		{
			external_media_transcripts: [transcriptRow({ transcript_chunks_done: 30 })],
			transcribe_chunks: rowsFor(0, 30),
		},
		{ upsert: "external_media_transcripts" },
	);
	await assert.rejects(persistTranscribeJob(db.client, job("done", doneResult(30))), /failed/);
	assert.equal(db.tables.transcribe_chunks.length, 30);
	assert.equal(db.ops.some((o) => o.op === "delete"), false);
	// Same on a table written with update.
	const project = fakeDb(
		{
			library_items: [{ id: "i1", library_id: "p1", transcript_status: "processing" }],
			transcribe_chunks: rowsFor(0, 30).map((r) => ({ ...r, ...chunkTargetKey({ table: "library_items", match: { id: "i1", library_id: "p1" } }) })),
		},
		{ update: "library_items" },
	);
	await assert.rejects(
		persistTranscribeJob(project.client, { ...job("done", doneResult(30)), tool: "project_transcribe", args: { itemId: "i1", projectId: "p1" } }),
	);
	assert.equal(project.tables.transcribe_chunks.length, 30);
});

test("done with the whole file (no resume, or an old worker given the words) is stored as sent and reads no words", async () => {
	// Rows from this run, no body yet (a short file).
	const short = fakeDb({ external_media_transcripts: [transcriptRow()], transcribe_chunks: rowsFor(0, CHUNKS) });
	assert.deepEqual(await persistTranscribeJob(short.client, job("done", doneResult(0))), FULL);
	assert.deepEqual(stored(short).transcript_json, FULL);
	assert.equal(short.ops.some((o) => o.op === "select" && readsWords(o.columns)), false);
	assert.equal(short.tables.transcribe_chunks.length, 0);
	// A Salad body from the same run: its first word settles it without reading the rows.
	const long = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_json: saladBody(30) })],
		transcribe_chunks: rowsFor(0, CHUNKS),
	});
	const full = { ...previewResult(FULL), transcript: FULL };
	assert.deepEqual(await persistTranscribeJob(long.client, job("done", full)), FULL);
	assert.deepEqual(stored(long).transcript_json, FULL);
	assert.deepEqual(
		long.ops.filter((o) => o.op === "select").map((o) => o.table),
		["external_media_transcripts"],
	);
});

test("a finished transcript from before is not merged into a new run", async () => {
	// The row's old transcript (another model, first word earlier) has no chunks_done.
	const old = { model: "whisper-base", language: "en", text: "old", words: [{ text: "um", start: 0.2, end: 0.4 }, ...FULL.words], duration_sec: DURATION, version: 1 };
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_json: old })],
		transcribe_chunks: rowsFor(0, CHUNKS),
	});
	await persistTranscribeJob(db.client, job("done", doneResult(0)));
	assert.deepEqual(stored(db).transcript_json, FULL);
	// The same while it runs: a whole body replaces the old one.
	const running = fakeDb({ external_media_transcripts: [transcriptRow({ transcript_json: old })], transcribe_chunks: rowsFor(0, 6) });
	await persistTranscribeJob(running.client, job("running", chunkSaveResult(workerDoc(0, 6), 6, CHUNKS)));
	assert.deepEqual(stored(running).transcript_json?.words, workerDoc(0, 6).words);
	assert.equal(stored(running).transcript_json?.chunks_done, 6);
});

test("a resumed worker's running body save keeps the words it skipped", async () => {
	// Killed at chunk 20 with every chunk saved as a row and no body yet; the
	// resumed worker saved rows 20..32 and its 5-minute body save carries 20..32 only.
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_chunks_done: 32 })],
		transcribe_chunks: rowsFor(0, 32),
	});
	const save = chunkSaveResult(workerDoc(20, 33), 33, CHUNKS, {
		chunk: { index: 32, startSec: PLAN[32].startSec, words: localWords(32), language: "en" },
		withBody: true,
	});
	assert.equal(await persistTranscribeJob(db.client, job("running", save)), null);
	assert.deepEqual(stored(db).transcript_json?.words, workerDoc(0, 33).words);
	assert.equal(stored(db).transcript_json?.chunks_done, 33);
	assert.equal(stored(db).transcript_chunks_done, 33);
	assert.equal(db.tables.transcribe_chunks.length, 33, "the chunk row is saved and none deleted");
	// The next resume reads the body's reach and the rows after it, still without words.
	const resume = await loadTranscribeResume(db.client, "source_transcribe", ARGS);
	assert.deepEqual(resume, { chunksDone: 33, transcript: { words: [] } });
	// And the done write is whole.
	await persistTranscribeJob(db.client, job("done", doneResult(20)));
	assert.deepEqual(stored(db).transcript_json, FULL);
});

test("an older worker that sends its whole body each chunk, resumed light from a body-only transcript", async () => {
	const db = fakeDb({
		external_media_transcripts: [transcriptRow({ transcript_json: saladBody(12), transcript_chunks_done: 12 })],
	});
	const resume = await loadTranscribeResume(db.client, "source_transcribe", ARGS);
	assert.equal(resume?.chunksDone, 12);
	// Its opening save carries the counts and no body.
	const opening = chunkSaveResult(workerDoc(12, 12), 12, CHUNKS);
	assert.equal("transcript" in opening, false);
	await persistTranscribeJob(db.client, job("running", opening));
	for (let done = 13; done <= 15; done++) {
		await persistTranscribeJob(db.client, job("running", chunkSaveResult(workerDoc(12, done), done, CHUNKS)));
		assert.deepEqual(stored(db).transcript_json?.words, workerDoc(0, done).words, `after chunk ${done}`);
		assert.equal(stored(db).transcript_json?.chunks_done, done);
	}
	await persistTranscribeJob(db.client, job("done", doneResult(12)));
	assert.deepEqual(stored(db).transcript_json, FULL);
});

test("library_items: the done merge goes through the update path", async () => {
	const target = { table: "library_items", match: { id: "i1", library_id: "p1" } };
	const key = chunkTargetKey(target);
	const db = fakeDb({
		library_items: [{ id: "i1", library_id: "p1", transcript_status: "processing", transcript_json: saladBody(10) }],
		transcribe_chunks: rowsFor(10, 25).map((r) => ({ ...r, ...key })),
	});
	await persistTranscribeJob(db.client, {
		...job("done", doneResult(25)),
		tool: "project_transcribe",
		args: { itemId: "i1", projectId: "p1" },
	});
	const row = db.tables.library_items[0] as Row & { transcript_json?: unknown };
	assert.deepEqual(row.transcript_json, FULL);
	assert.equal(row.transcript_status, "done");
	assert.equal(db.tables.transcribe_chunks.length, 0);
});

test("an empty resume words list is harmless to the worker", () => {
	const tail = pieces(20, 23);
	assert.deepEqual(mergeParts([{ startSec: 0, words: [] }, ...tail], null, "en"), mergeParts(tail, null, "en"));
	// The opening save after a light resume carries counts only, so the stored body is left alone.
	const opening = chunkSaveResult(mergeParts([{ startSec: 0, words: [] }], null, "en"), 20, CHUNKS);
	assert.deepEqual(opening, { chunksDone: 20, chunksTotal: CHUNKS });
	const server = read("workers/transcribe/src/server.mjs");
	assert.match(server, /const skip = Math\.min\(Number\(args\.resume\?\.chunksDone\) \|\| 0, slices\.length\);/);
	assert.match(server, /if \(skip > 0 && Array\.isArray\(args\.resume\?\.transcript\?\.words\)\) \{/);
	assert.match(server, /pieces\.push\(\{ startSec: 0, words: args\.resume\.transcript\.words \}\);/);
});

test("wiring: the pending route offers the light resume and the done preview counts the stored words", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /const resume = await loadTranscribeResume\(/);
	const route = read("app/api/worker/jobs/route.ts");
	assert.match(route, /const stored = await persistTranscribeJob\(supabase, \{/);
	assert.match(route, /const transcript =\s*stored \?\?/);
	const persist = read("lib/fleet/transcribe-persist.ts");
	const resumeAt = persist.indexOf("export async function loadTranscribeResume(");
	assert.ok(resumeAt > 0);
	const resumeBody = persist.slice(resumeAt);
	assert.doesNotMatch(resumeBody, /select\("[^"]*\bwords\b(?!->)/, "the resume reads no words list");
	assert.doesNotMatch(resumeBody, /select\("transcript_json/, "the resume reads no transcript body");
});
