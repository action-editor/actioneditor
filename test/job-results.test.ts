/**
 * Large job results off the mcp_jobs row (lib/mcp/job-results.ts):
 * the threshold, the stub,
 * store / read / discard against a fake client, the readers that resolve a
 * stub (readJobFollowingRetries, mcp_job_status), the jobs route's use of it,
 * and the table in supabase/schema.sql.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { schemaColumn, schemaHasRls, schemaIndex, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";
import {
	discardJobResult,
	finishedResultMayMove,
	MAX_STUB_BYTES,
	MAX_STUB_FIELD_BYTES,
	MIN_OFFLOAD_BYTES,
	RESULT_BYTES_KEY,
	RESULT_OMITTED_KEY,
	RESULT_REF_KEY,
	RESULTS_TABLE,
	readJobResult,
	resultBytes,
	resultOffloadBytes,
	resultRefOf,
	resultStub,
	shouldOffloadResult,
	storeJobResult,
	stubBudget,
} from "../lib/mcp/job-results";
import { readJobFollowingRetries } from "../lib/mcp/retry-chain";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const JOB = "11111111-1111-4111-8111-111111111111";
const OTHER_JOB = "22222222-2222-4222-8222-222222222222";
const REF = "33333333-3333-4333-8333-333333333333";

// ─── A fake PostgREST client over in-memory tables ──────────────────────────

type Row = Record<string, unknown>;
type Reply = { data: unknown; error: { message: string } | null };

interface FakeOptions {
	/** Insert replies with this error. */
	insertError?: string;
	/** Insert hands back this id instead of a fresh uuid. */
	insertId?: unknown;
	/** Any call on this table throws. */
	throwOn?: string;
	/** A select on this table replies with this error. */
	selectError?: string;
}

interface Call {
	table: string;
	op: "select" | "insert" | "delete" | "update";
	filters: Array<[string, unknown]>;
	values?: Row;
}

function fakeClient(tables: Record<string, Row[]>, opts: FakeOptions = {}) {
	const calls: Call[] = [];
	let serial = 0;
	const client = {
		from(table: string) {
			if (opts.throwOn === table) throw new Error(`${table} unavailable`);
			const call: Call = { table, op: "select", filters: [] };
			calls.push(call);
			const rows = (): Row[] => {
				if (!tables[table]) tables[table] = [];
				return tables[table];
			};
			const matching = () => rows().filter((row) => call.filters.every(([k, v]) => row[k] === v));
			const run = (): Reply => {
				if (call.op === "insert") {
					if (opts.insertError) return { data: null, error: { message: opts.insertError } };
					serial += 1;
					const id = opts.insertId !== undefined ? opts.insertId : `44444444-4444-4444-8444-${String(serial).padStart(12, "0")}`;
					const row = { id, ...call.values };
					rows().push(row);
					return { data: { id }, error: null };
				}
				if (call.op === "delete") {
					const keep = rows().filter((row) => !call.filters.every(([k, v]) => row[k] === v));
					tables[table] = keep;
					return { data: null, error: null };
				}
				if (opts.selectError) return { data: null, error: { message: opts.selectError } };
				const found = matching();
				return { data: found[0] ?? null, error: null };
			};
			const builder = {
				select(_columns?: string) {
					return builder;
				},
				insert(values: Row) {
					call.op = "insert";
					call.values = values;
					return builder;
				},
				// A delete is awaited straight after its one filter.
				delete() {
					call.op = "delete";
					return {
						eq(column: string, value: unknown): Promise<Reply> {
							call.filters.push([column, value]);
							return Promise.resolve(run());
						},
					};
				},
				eq(column: string, value: unknown) {
					call.filters.push([column, value]);
					return builder;
				},
				async maybeSingle(): Promise<Reply> {
					return run();
				},
				async single(): Promise<Reply> {
					return run();
				},
			};
			return builder;
		},
	};
	return { client: client as unknown as Parameters<typeof storeJobResult>[0], calls, tables };
}

const big = (n: number) => "x".repeat(n);

// ─── Threshold and size ─────────────────────────────────────────────────────

test("JOB_RESULT_OFFLOAD_BYTES: 0 unless a whole number above 0, and never under 1 KB", () => {
	for (const value of [undefined, "", "0", "-5", "1.5", "abc", "1e5", "16k"]) {
		assert.equal(resultOffloadBytes({ JOB_RESULT_OFFLOAD_BYTES: value }), 0, String(value));
	}
	assert.equal(resultOffloadBytes({}), 0);
	assert.equal(resultOffloadBytes({ JOB_RESULT_OFFLOAD_BYTES: "500" }), MIN_OFFLOAD_BYTES);
	assert.equal(resultOffloadBytes({ JOB_RESULT_OFFLOAD_BYTES: "16384" }), 16_384);
	assert.equal(resultOffloadBytes({ JOB_RESULT_OFFLOAD_BYTES: " 20000 " }), 20_000);
});

test("a result's size is its JSON in UTF-8 bytes", () => {
	assert.equal(resultBytes({ a: 1 }), 7);
	assert.equal(resultBytes("é"), 4, "two bytes and two quotes");
	assert.equal(resultBytes(null), 4);
	assert.equal(resultBytes(undefined), 0);
	const loop: Record<string, unknown> = {};
	loop.self = loop;
	assert.equal(resultBytes(loop), 0);
	assert.equal(resultBytes({ n: BigInt(1) }), 0);
});

test("only a finished result that is not a child's may leave the row", () => {
	assert.equal(finishedResultMayMove({ status: "done", result: { a: 1 } }), true);
	assert.equal(finishedResultMayMove({ status: "error", result: { a: 1 }, args: {} }), true);
	assert.equal(finishedResultMayMove({ status: "running", result: { chunksDone: 3 } }), false, "resume data stays");
	assert.equal(finishedResultMayMove({ status: undefined, result: { a: 1 } }), false);
	assert.equal(finishedResultMayMove({ status: "done", result: null }), false);
	assert.equal(finishedResultMayMove({ status: "done", result: undefined }), false);
	assert.equal(
		finishedResultMayMove({ status: "done", result: { a: 1 }, args: { __parentJobId: JOB } }),
		false,
		"the parent reads a child's result from the row",
	);
});

test("a result moves only above the threshold, and a stub never moves again", () => {
	assert.equal(shouldOffloadResult({ s: big(2_000) }, 1_024), true);
	assert.equal(shouldOffloadResult({ s: big(10) }, 1_024), false);
	assert.equal(shouldOffloadResult({ s: big(2_000) }, 0), false);
	assert.equal(shouldOffloadResult(null, 1_024), false);
	assert.equal(shouldOffloadResult({ [RESULT_REF_KEY]: REF, s: big(2_000) }, 1_024), false);
	assert.equal(stubBudget(1_024), 256);
	assert.equal(stubBudget(16_384), MAX_STUB_BYTES);
	assert.equal(stubBudget(1_000_000), MAX_STUB_BYTES);
});

test("a stub keeps the small top-level fields in order and names the rest", () => {
	const result = {
		ok: true,
		url: "https://cdn.test/v.mp4",
		mediaId: "m1",
		words: Array.from({ length: 400 }, (_, i) => `w${i}`),
		summary: "short",
		huge: big(MAX_STUB_FIELD_BYTES + 1),
		skipped: undefined,
	};
	const stub = resultStub(result, REF, 9_999);
	assert.deepEqual(Object.keys(stub), ["ok", "url", "mediaId", "summary", RESULT_REF_KEY, RESULT_BYTES_KEY, RESULT_OMITTED_KEY]);
	assert.equal(stub[RESULT_REF_KEY], REF);
	assert.equal(stub[RESULT_BYTES_KEY], 9_999);
	assert.deepEqual(stub[RESULT_OMITTED_KEY], ["words", "huge"]);
	// A tight budget keeps what fits, in order.
	const tight = resultStub({ a: big(40), b: big(40), c: 1 }, REF, 100, 60);
	assert.deepEqual(Object.keys(tight).filter((k) => !k.startsWith("__")), ["a", "c"]);
	assert.deepEqual(tight[RESULT_OMITTED_KEY], ["b"]);
	// Not an object: just the ref and the size.
	assert.deepEqual(resultStub([1, 2, 3], REF, 7), { [RESULT_REF_KEY]: REF, [RESULT_BYTES_KEY]: 7 });
	// At most 50 omitted keys are listed.
	const wide = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, big(MAX_STUB_FIELD_BYTES + 1)]));
	assert.equal((resultStub(wide, REF, 1)[RESULT_OMITTED_KEY] as string[]).length, 50);
	// A stub's own keys in the result are not copied.
	assert.equal(resultStub({ [RESULT_REF_KEY]: "old", ok: 1 }, REF, 1)[RESULT_REF_KEY], REF);
});

test("resultRefOf reads only a uuid __resultRef on an object", () => {
	assert.equal(resultRefOf({ [RESULT_REF_KEY]: REF }), REF);
	assert.equal(resultRefOf({ [RESULT_REF_KEY]: "not-a-uuid" }), null);
	assert.equal(resultRefOf({ [RESULT_REF_KEY]: 5 }), null);
	assert.equal(resultRefOf([REF]), null);
	assert.equal(resultRefOf(REF), null);
	assert.equal(resultRefOf(null), null);
});

// ─── Store, read, discard ───────────────────────────────────────────────────

test("a result over the threshold is stored and read back through __resultRef", async () => {
	const fake = fakeClient({ mcp_job_results: [] });
	const result = { ok: true, mediaId: "m1", transcript: { words: Array.from({ length: 300 }, (_, i) => ({ w: `word${i}`, s: i })) } };
	const bytes = resultBytes(result);
	const stored = await storeJobResult(fake.client, { jobId: JOB, result, maxBytes: 1_024 });
	assert.ok(stored.ref, "stored");
	assert.equal(stored.bytes, bytes);
	const stub = stored.result as Record<string, unknown>;
	assert.equal(stub[RESULT_REF_KEY], stored.ref);
	assert.equal(stub.ok, true);
	assert.equal(stub.mediaId, "m1");
	assert.equal(stub.transcript, undefined);
	assert.deepEqual(stub[RESULT_OMITTED_KEY], ["transcript"]);
	assert.ok(resultBytes(stub) < 1_024, "the row keeps a small stub");
	assert.deepEqual(fake.tables.mcp_job_results, [{ id: stored.ref, job_id: JOB, result, bytes }]);
	assert.equal(fake.calls[0].table, RESULTS_TABLE);
	assert.equal(fake.calls[0].op, "insert");
	// Read back whole.
	assert.deepEqual(await readJobResult(fake.client, JOB, stub), result);
	const select = fake.calls.at(-1);
	assert.deepEqual(select?.filters, [
		["id", stored.ref],
		["job_id", JOB],
	]);
});

test("a result under the threshold, or one that cannot be saved, stays on the row", async () => {
	const small = fakeClient({});
	const out = await storeJobResult(small.client, { jobId: JOB, result: { ok: true }, maxBytes: 1_024 });
	assert.deepEqual(out, { result: { ok: true }, ref: null, bytes: 11 });
	assert.equal(small.calls.length, 0, "no insert");
	const result = { s: big(5_000) };
	for (const opts of [{ insertError: "permission denied" }, { insertId: "not-a-uuid" }, { insertId: null }, { throwOn: RESULTS_TABLE }]) {
		const fake = fakeClient({}, opts);
		const kept = await storeJobResult(fake.client, { jobId: JOB, result, maxBytes: 1_024 });
		assert.equal(kept.result, result, JSON.stringify(opts));
		assert.equal(kept.ref, null, JSON.stringify(opts));
	}
});

test("reading a row that is not a stub costs nothing", async () => {
	const fake = fakeClient({});
	const plain = { ok: true, url: "u" };
	assert.equal(await readJobResult(fake.client, JOB, plain), plain);
	assert.equal(await readJobResult(fake.client, JOB, null), null);
	assert.equal(await readJobResult(fake.client, JOB, "text"), "text");
	assert.equal(fake.calls.length, 0);
});

test("a stub is read only with its own job's id, and falls back to itself", async () => {
	const fake = fakeClient({ mcp_job_results: [{ id: REF, job_id: OTHER_JOB, result: { secret: true }, bytes: 10 }] });
	const stub = { ok: true, [RESULT_REF_KEY]: REF, [RESULT_BYTES_KEY]: 10 };
	assert.deepEqual(await readJobResult(fake.client, JOB, stub), stub, "another job's result is never read");
	assert.deepEqual(await readJobResult(fake.client, OTHER_JOB, stub), { secret: true });
	const missing = fakeClient({ mcp_job_results: [] });
	assert.deepEqual(await readJobResult(missing.client, JOB, stub), stub);
	const failing = fakeClient({ mcp_job_results: [] }, { selectError: "timeout" });
	assert.deepEqual(await readJobResult(failing.client, JOB, stub), stub);
	const throwing = fakeClient({}, { throwOn: RESULTS_TABLE });
	assert.deepEqual(await readJobResult(throwing.client, JOB, stub), stub);
});

test("a write that did not land deletes the result it stored", async () => {
	const fake = fakeClient({ mcp_job_results: [{ id: REF, job_id: JOB, result: 1, bytes: 1 }] });
	await discardJobResult(fake.client, REF);
	assert.deepEqual(fake.tables.mcp_job_results, []);
	assert.deepEqual(fake.calls[0], { table: RESULTS_TABLE, op: "delete", filters: [["id", REF]] });
	const none = fakeClient({});
	await discardJobResult(none.client, null);
	await discardJobResult(none.client, undefined);
	assert.equal(none.calls.length, 0);
	await discardJobResult(fakeClient({}, { throwOn: RESULTS_TABLE }).client, REF);
});

// ─── The readers ────────────────────────────────────────────────────────────

test("readJobFollowingRetries hands back a stored result whole, and other rows as read", async () => {
	const result = { ok: true, words: big(3_000) };
	const stub = { ok: true, [RESULT_REF_KEY]: REF, [RESULT_BYTES_KEY]: 3_020 };
	const fake = fakeClient({
		mcp_jobs: [
			{ id: "first", user_id: "u", status: "error", result: null, args: { __retryJobId: JOB } },
			{ id: JOB, user_id: "u", status: "done", result: stub, args: {} },
		],
		mcp_job_results: [{ id: REF, job_id: JOB, result, bytes: 3_020 }],
	});
	const out = await readJobFollowingRetries<{ status: string; result: unknown }>(fake.client, "first", "u", "status, result");
	assert.equal(out.jobId, JOB);
	assert.deepEqual(out.row?.result, result);
	assert.equal(out.row?.status, "done");

	const plain = fakeClient({ mcp_jobs: [{ id: "a", user_id: "u", status: "done", result: { ok: 1 }, args: {} }] });
	const row = (await readJobFollowingRetries(plain.client, "a", "u", "status, result")).row;
	assert.deepEqual(row, { id: "a", user_id: "u", status: "done", result: { ok: 1 }, args: {} });
	assert.ok(plain.calls.every((c) => c.table === "mcp_jobs"), "no results-table read without a stub");
});

test("mcp_job_status resolves a stub and re-reads a running row every poll interval", () => {
	const src = read("lib/mcp/tools/jobs.ts");
	assert.match(src, /data\.result = await readJobResult\(ctx\.supabase, data\.id, data\.result\);\s*return data;/);
	assert.match(src, /await sleep\(POLL_INTERVAL_MS\);\s*data = await fetchRow\(\);/);
});

test("the jobs route moves only a finished result, and drops the stored copy when its write did not land", () => {
	const src = read("app/api/worker/jobs/route.ts");
	assert.match(src, /offloadBytes > 0 && finishedResultMayMove\(\{ status: body\.status, result: update\.result, args: row\?\.args \}\)/);
	assert.match(src, /\.\.\.\(stored\?\.ref \? \{ result: stored\.result, result_ref: stored\.ref \} : \{\}\),/);
	assert.match(src, /if \(\(error \|\| !written\) && stored\?\.ref\) await discardJobResult\(supabase, stored\.ref\);/);
	// The domain blocks after the write still read the whole result.
	assert.match(src, /result: \(update\.result \?\? body\.result\) as unknown,/);
});

// ─── The table (supabase/schema.sql) ────────────────────────────────────────

test("the results table is service-role only, and keeps finished jobs", () => {
	const sql = schemaTableStatements("mcp_job_results");
	assert.equal(schemaColumn("mcp_job_results", "id"), '"id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL');
	assert.match(sql, /ADD CONSTRAINT "mcp_job_results_pkey" PRIMARY KEY \("id"\);/);
	assert.equal(schemaColumn("mcp_job_results", "job_id"), '"job_id" "uuid" NOT NULL');
	assert.match(sql, /FOREIGN KEY \("job_id"\) REFERENCES "public"\."mcp_jobs"\("id"\) ON DELETE RESTRICT;/);
	assert.equal(schemaColumn("mcp_job_results", "result"), '"result" "jsonb" NOT NULL');
	assert.equal(schemaColumn("mcp_job_results", "bytes"), '"bytes" integer NOT NULL');
	assert.match(sql, /CONSTRAINT "mcp_job_results_bytes_check" CHECK \(\("bytes" >= 0\)\)/);
	assert.match(schemaIndex("idx_mcp_job_results_job"), /ON "public"\."mcp_job_results" USING "btree" \("job_id"\);/);
	assert.ok(schemaHasRls("mcp_job_results"));
	assert.equal(schemaPrivileges("mcp_job_results"), 'GRANT ALL ON TABLE "public"."mcp_job_results" TO "service_role";');
	assert.doesNotMatch(sql, /cascade/i, "no cascade delete");
	assert.doesNotMatch(sql, /create policy/i, "no policies: service role only");
});
