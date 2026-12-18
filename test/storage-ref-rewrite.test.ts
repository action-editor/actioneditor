/**
 * A move's reference rewrite, one listed column per call
 * (lib/storage/ref-rewrite.ts; replace_storage_ref_column and
 * replace_storage_ref_job_results in supabase/schema.sql).
 *
 * replace_storage_ref rewrote every column in one statement, and on
 * 2026-11-18 that statement outgrew the API's statement timeout. The helper
 * calls replace_storage_ref_column once per (table, column) with every pair
 * of the move, then replace_storage_ref_job_results; a timed-out call is
 * made once more; a failure names its column and says whether anything was
 * rewritten. The two functions keep replace_storage_ref's matching rule word
 * for word.
 *
 * The last test runs the SQL itself, in PGlite, beside replace_storage_ref:
 * the same rows end the same way on text, varchar, text[] and jsonb
 * columns. It runs when PGLITE_ENTRY is the path of @electric-sql/pglite's
 * dist/index.js (not a dependency of this repo).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	JOB_RESULTS,
	PAIRS_PER_CALL,
	rewriteStorageRefs,
	STATEMENT_TIMEOUT,
	type StorageRefPair,
	StorageRefRewriteError,
} from "../lib/storage/ref-rewrite";
import { SCHEMA_ACCESS_RULES, schemaFor, schemaFunction, schemaPrivileges, SUPABASE_STUBS } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
/** The two per-column functions, and the one-statement rewrite they took over from, as supabase/schema.sql defines them. */
const NEW_FUNCTIONS = ["replace_storage_ref_column", "replace_storage_ref_job_results"];
const SQL = NEW_FUNCTIONS.map(schemaFunction).join("\n\n");
const OLD_SQL = schemaFunction("replace_storage_ref");

const U = "11111111-2222-4333-8444-555555555555";
const URL_OLD = "https://cdn.test/old-1.mp4";
const URL_NEW = "https://cdn.test/new-1.mp4";
const ID_OLD = "old-1";
const ID_NEW = "new-1";
const MOVE: StorageRefPair[] = [
	[URL_OLD, URL_NEW],
	[ID_OLD, ID_NEW],
];

const COLUMNS = [
	{ table_name: "shotstack_templates", column_name: "edit" },
	{ table_name: "external_media_transcripts", column_name: "provider_file_id" },
	// storage_ref_columns() is a union all: a pair can come twice.
	{ table_name: "shotstack_templates", column_name: "edit" },
	{ table_name: "source_user_groups", column_name: "file_ids" },
];

type Call = { fn: string; args: Record<string, unknown> };
type Reply = { data?: unknown; error?: { code?: string; message: string } | null } | Error;

/** A database answering storage_ref_columns() with `columns` and every rewrite with `reply`. */
function fakeDb(reply: (call: Call, at: string, nth: number) => Reply | undefined, columns: unknown = COLUMNS) {
	const calls: Call[] = [];
	const tries = new Map<string, number>();
	const db = {
		rpc: async (fn: string, args: Record<string, unknown> = {}) => {
			calls.push({ fn, args });
			if (fn === "storage_ref_columns") {
				return columns instanceof Error ? { data: null, error: { code: "PGRST003", message: columns.message } } : { data: columns, error: null };
			}
			const at = fn === "replace_storage_ref_column" ? `${args.p_table}.${args.p_column}` : `${JOB_RESULTS.table}.${JOB_RESULTS.column}`;
			const nth = (tries.get(at) ?? 0) + 1;
			tries.set(at, nth);
			const answer = reply({ fn, args }, at, nth);
			if (answer instanceof Error) throw answer;
			return { data: answer?.data ?? 0, error: answer?.error ?? null };
		},
	};
	return { db: db as unknown as SupabaseClient, calls, rewrites: () => calls.filter((c) => c.fn !== "storage_ref_columns") };
}

/** What `fn` returns or throws, and the console.warn lines it wrote. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T | null; error: unknown; warned: string[] }> {
	const warned: string[] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]) => {
		warned.push(args.map(String).join(" "));
	};
	try {
		return { result: await fn(), error: null, warned };
	} catch (error) {
		return { result: null, error, warned };
	} finally {
		console.warn = original;
	}
}

const timeout = { code: STATEMENT_TIMEOUT, message: "canceling statement due to statement timeout" };

// ── The helper ─────────────────────────────────────────────────────────────

test("every listed column once, with every pair in one call, then the owner's job results; rows summed", async () => {
	const rows: Record<string, number> = {
		"shotstack_templates.edit": 2,
		"external_media_transcripts.provider_file_id": 1,
		"source_user_groups.file_ids": 0,
		"mcp_jobs.result": 3,
	};
	const { db, calls } = fakeDb((_call, at) => ({ data: rows[at] }));
	const out = await rewriteStorageRefs(db, MOVE, { userId: U });

	assert.deepEqual(calls, [
		{ fn: "storage_ref_columns", args: {} },
		...["shotstack_templates.edit", "external_media_transcripts.provider_file_id", "source_user_groups.file_ids"].map((at) => ({
			fn: "replace_storage_ref_column",
			args: { p_table: at.split(".")[0], p_column: at.split(".")[1], p_old: [URL_OLD, ID_OLD], p_new: [URL_NEW, ID_NEW] },
		})),
		{ fn: "replace_storage_ref_job_results", args: { p_old: [URL_OLD, ID_OLD], p_new: [URL_NEW, ID_NEW], p_user: U } },
	]);
	assert.deepEqual(out, {
		rowsUpdated: 6,
		changed: [
			{ table: "shotstack_templates", column: "edit", rowsUpdated: 2 },
			{ table: "external_media_transcripts", column: "provider_file_id", rowsUpdated: 1 },
			{ table: "mcp_jobs", column: "result", rowsUpdated: 3 },
		],
	});
});

test("no user, no job results; no pair left to rewrite, no call at all", async () => {
	const plain = fakeDb(() => ({ data: 1 }));
	assert.equal((await rewriteStorageRefs(plain.db, MOVE)).rowsUpdated, 3);
	assert.ok(!plain.calls.some((c) => c.fn === "replace_storage_ref_job_results"));

	const none = fakeDb(() => ({ data: 1 }));
	const out = await rewriteStorageRefs(none.db, [["", "x"], ["x", ""], ["same", "same"]], { userId: U });
	assert.deepEqual(out, { rowsUpdated: 0, changed: [] });
	assert.deepEqual(none.calls, []);

	// An empty pair is dropped, the rest keep their order.
	const some = fakeDb(() => ({ data: 0 }));
	await rewriteStorageRefs(some.db, [["a", "a"], [ID_OLD, ID_NEW], ["", "b"], [URL_OLD, URL_NEW]]);
	assert.deepEqual(some.rewrites()[0].args.p_old, [ID_OLD, URL_OLD]);
});

test(`at most ${PAIRS_PER_CALL} pairs per call, in the order given, each column's calls summed`, async () => {
	// A split upload of 25 parts: a URL and an id each.
	const pairs: StorageRefPair[] = Array.from({ length: 25 }, (_, i) => [
		[`https://cdn.test/p${i}.mp4`, `https://cdn.test/q${i}.mp4`] as const,
		[`p${i}`, `q${i}`] as const,
	]).flat();
	const { db, rewrites } = fakeDb((call) => ({ data: (call.args.p_old as string[]).length }));
	const out = await rewriteStorageRefs(db, pairs, { userId: U });
	const calls = rewrites();
	assert.equal(calls.length, 4 * 3, "three calls for each of three columns and the job results");
	for (let i = 0; i < calls.length; i += 3) {
		const sent = calls.slice(i, i + 3);
		assert.deepEqual(
			sent.map((c) => (c.args.p_old as string[]).length),
			[20, 20, 10],
		);
		assert.deepEqual(
			sent.flatMap((c) => c.args.p_old as string[]),
			pairs.map((p) => p[0]),
		);
		assert.deepEqual(
			sent.flatMap((c) => c.args.p_new as string[]),
			pairs.map((p) => p[1]),
		);
	}
	assert.deepEqual(
		out.changed.map((c) => c.rowsUpdated),
		[50, 50, 50, 50],
	);
	assert.equal(out.rowsUpdated, 200);
});

test("a call the statement timeout canceled is made once more, and its rows count", async () => {
	const { db, rewrites } = fakeDb((_call, at, nth) => (at === "external_media_transcripts.provider_file_id" && nth === 1 ? { error: timeout } : { data: 1 }));
	const { result, warned } = await quietly(() => rewriteStorageRefs(db, MOVE));
	assert.equal(result?.rowsUpdated, 3);
	assert.deepEqual(
		rewrites().map((c) => c.args.p_column),
		["edit", "provider_file_id", "provider_file_id", "file_ids"],
	);
	assert.equal(warned.length, 1);
	assert.match(warned[0], /^\[storage-ref-rewrite\] external_media_transcripts\.provider_file_id \d+\.\d s, timed out and tried again: done$/);
});

test("a second timeout fails the rewrite with the column named, and nothing after it runs", async () => {
	// First column: nothing was rewritten.
	const first = fakeDb((_call, at) => (at === "shotstack_templates.edit" ? { error: timeout } : { data: 1 }));
	const { error, warned } = await quietly(() => rewriteStorageRefs(first.db, MOVE, { userId: U }));
	assert.ok(error instanceof StorageRefRewriteError);
	assert.equal(error.message, "shotstack_templates.edit: canceling statement due to statement timeout (tried twice)");
	assert.deepEqual(
		[error.table, error.column, error.code, error.rowsUpdated, error.answerLost, error.changedNothing],
		["shotstack_templates", "edit", STATEMENT_TIMEOUT, 0, false, true],
	);
	assert.equal(first.rewrites().length, 2, "tried twice, and no column after it");
	assert.match(warned.join("\n"), /shotstack_templates\.edit [\d.]+ s, timed out and tried again: failed/);

	// A later column: what the columns before it changed is reported, and is committed.
	const later = fakeDb((_call, at) => (at === "source_user_groups.file_ids" ? { error: timeout } : { data: 2 }));
	const { error: laterError } = await quietly(() => rewriteStorageRefs(later.db, MOVE, { userId: U }));
	assert.ok(laterError instanceof StorageRefRewriteError);
	assert.deepEqual(
		[laterError.table, laterError.column, laterError.rowsUpdated, laterError.changedNothing],
		["source_user_groups", "file_ids", 4, false],
	);
	assert.deepEqual(laterError.changed, [
		{ table: "shotstack_templates", column: "edit", rowsUpdated: 2 },
		{ table: "external_media_transcripts", column: "provider_file_id", rowsUpdated: 2 },
	]);
	assert.ok(!later.calls.some((c) => c.fn === "replace_storage_ref_job_results"));
});

test("no other failure is tried again", async () => {
	for (const failure of [
		{ code: "23505", message: 'duplicate key value violates unique constraint "x_key"' },
		{ code: "22023", message: "x.y is not a column storage_ref_columns() lists" },
		{ code: "PGRST003", message: "Timed out acquiring connection from connection pool." },
	]) {
		const { db, rewrites } = fakeDb(() => ({ error: failure }));
		const { error } = await quietly(() => rewriteStorageRefs(db, MOVE));
		assert.ok(error instanceof StorageRefRewriteError, failure.code);
		assert.equal(rewrites().length, 1, failure.code);
		assert.equal(error.message, `shotstack_templates.edit: ${failure.message}`);
		assert.deepEqual([error.code, error.answerLost, error.changedNothing], [failure.code, false, true]);
	}
});

test("a call that got no answer may have committed: never 'changed nothing'", async () => {
	for (const reply of [
		// postgrest-js when fetch fails
		{ error: { code: "", message: "TypeError: fetch failed" } },
		// a gateway's page instead of PostgREST's answer
		{ error: { message: "<html><body>502 Bad Gateway</body></html>" } },
		new Error("socket hang up"),
	] as Reply[]) {
		const { db, rewrites } = fakeDb(() => reply);
		const { error } = await quietly(() => rewriteStorageRefs(db, MOVE));
		assert.ok(error instanceof StorageRefRewriteError);
		assert.deepEqual([error.table, error.code, error.answerLost, error.changedNothing], ["shotstack_templates", null, true, false]);
		assert.equal(rewrites().length, 1, "not tried again");
	}
});

test("a failure in a later batch of a column counts the batches before it", async () => {
	const pairs: StorageRefPair[] = Array.from({ length: 25 }, (_, i) => [`a${i}`, `b${i}`] as const);
	const { db } = fakeDb((_call, at, nth) => (at === "shotstack_templates.edit" && nth === 2 ? { error: { code: "23505", message: "duplicate key" } } : { data: 5 }));
	const { error } = await quietly(() => rewriteStorageRefs(db, pairs));
	assert.ok(error instanceof StorageRefRewriteError);
	assert.deepEqual([error.rowsUpdated, error.changedNothing], [5, false]);
	assert.deepEqual(error.changed, [{ table: "shotstack_templates", column: "edit", rowsUpdated: 5 }]);
});

test("the list of columns: read first, and a failure or an empty list rewrites nothing", async () => {
	const refused = fakeDb(() => ({ data: 1 }), new Error("Timed out acquiring connection from connection pool."));
	const { error } = await quietly(() => rewriteStorageRefs(refused.db, MOVE, { userId: U }));
	assert.ok(error instanceof StorageRefRewriteError);
	assert.equal(error.message, "the list of columns: Timed out acquiring connection from connection pool.");
	assert.deepEqual([error.table, error.column, error.changedNothing], [null, null, true]);
	assert.deepEqual(refused.rewrites(), []);

	for (const columns of [[], null, [{ table_name: "", column_name: "x" }]]) {
		const empty = fakeDb(() => ({ data: 1 }), columns);
		const { error: emptyError } = await quietly(() => rewriteStorageRefs(empty.db, MOVE, { userId: U }));
		assert.ok(emptyError instanceof StorageRefRewriteError);
		assert.equal(emptyError.message, "the list of columns: storage_ref_columns() listed no columns");
		assert.deepEqual(empty.rewrites(), [], "not even the job results");
	}
});

test("a slow call is named in one log line; a quick rewrite writes none", async () => {
	let clock = 0;
	const { db } = fakeDb((_call, at) => {
		clock += at === "source_user_groups.file_ids" ? 2_500 : 40;
		return { data: 0 };
	});
	const slow = await quietly(() => rewriteStorageRefs(db, MOVE, { userId: U }, { now: () => clock }));
	assert.deepEqual(slow.warned, ["[storage-ref-rewrite] source_user_groups.file_ids 2.5 s"]);

	const quick = await quietly(() => rewriteStorageRefs(fakeDb(() => ({ data: 0 })).db, MOVE, { userId: U }, { now: () => 0 }));
	assert.deepEqual(quick.warned, []);
});

// ── The functions in the schema ────────────────────────────────────────────

/** The parameter names of a function, from its definition's first line. */
function parameters(name: string): string[] {
	const first = schemaFunction(name).split("\n")[0];
	return [...first.slice(0, first.indexOf(") RETURNS ")).matchAll(/"(p_\w+)" /g)].map((m) => m[1]);
}

test("the helper calls the schema's functions by their parameter names", async () => {
	const params = new Map(NEW_FUNCTIONS.map((name) => [name, parameters(name)]));
	assert.deepEqual(params.get("replace_storage_ref_column"), ["p_table", "p_column", "p_old", "p_new"]);
	const { db, calls } = fakeDb(() => ({ data: 0 }));
	await rewriteStorageRefs(db, MOVE, { userId: U });
	for (const fn of params.keys()) {
		const sent = calls.find((c) => c.fn === fn);
		assert.ok(sent, fn);
		assert.deepEqual(Object.keys(sent.args).sort(), [...(params.get(fn) ?? [])].sort(), fn);
	}
	// The column list the helper reads is the one replace_storage_ref reads.
	assert.match(OLD_SQL, /for r in select distinct \* from public\.storage_ref_columns\(\) loop/);
	const cap = Number(/if cardinality\(olds\) > (\d+) then/.exec(SQL)?.[1]);
	assert.ok(cap >= PAIRS_PER_CALL, "the helper never sends more than a call takes");
});

test("which rows match, and what they become, is replace_storage_ref's rule word for word", () => {
	const old =
		/if coalesce\(p_old, ''\) = '' or coalesce\(p_new, ''\) = '' or p_old = p_new then\s+return;\s+end if;\s+pat := regexp_replace\(p_old, ('[^']*'), ('[^']*'), 'g'\)\s+\|\| ('[^']*');\s+rep := replace\(p_new, ('[^']*'), ('[^']*')\);/.exec(
			OLD_SQL,
		);
	assert.ok(old, "replace_storage_ref's rule is where it was");
	const [, escapeChars, escapeWith, notFollowedBy, backslash, backslashes] = old;
	const count = (needle: string) => SQL.split(needle).length - 1;
	// The same escaping of the old value, the same boundary, the same literal backslashes in the new value: in both functions.
	assert.equal(count(`regexp_replace(u.old_ref, ${escapeChars}, ${escapeWith}, 'g')`), 2);
	assert.equal(count(`|| ${notFollowedBy} order by u.k)`), 2);
	assert.equal(count(`replace(u.new_ref, ${backslash}, ${backslashes})`), 2);
	// The same pairs skipped: either side empty, or both the same.
	assert.equal(count("where coalesce(u.old_ref, '') <> '' and coalesce(u.new_ref, '') <> '' and u.old_ref <> u.new_ref;"), 2);
	// A row matches when the text holds the old value and the pattern matches it, strpos first:
	// the planner runs a plain AND's pattern first, on every row.
	assert.equal(count("case when strpos(%1$s, $1[%2$s]) > 0 then %1$s ~ $2[%2$s] else false end"), 1);
	assert.equal(count("case when strpos(s.v, $1[%1$s]) > 0 then s.v ~ $2[%1$s] else false end"), 1);
	assert.match(OLD_SQL, /where strpos\(%I::text, \$1\) > 0 and %I::text ~ \$3/);
	// It becomes regexp_replace(text, pattern, replacement, 'g') per pair, in order, cast back to the column's type.
	assert.equal(count("rewritten := format('regexp_replace(%s, $2[%s], $3[%s], ''g'')', rewritten, i, i);"), 2);
	assert.match(OLD_SQL, /set %I = regexp_replace\(%I::text, \$3, \$4, ''g''\)::%s/);
	assert.match(SQL, /execute format\('update public\.%I as t set %I = \(%s\)::%s where %s',/);
	assert.match(SQL, /select format_type\(a\.atttypid, a\.atttypmod\),/);
	// Only the owner's jobs, as replace_storage_ref: user_id = p_user::text.
	assert.match(SQL, /update public\.mcp_jobs as t set result = \(%s\)::jsonb'\s+' where t\.user_id = \$4 and exists/);
	assert.match(SQL, /using olds, pats, reps, p_user::text;/);
	assert.match(SQL, /if p_user is null then\s+return 0;/);
});

test("a column storage_ref_columns() does not list is refused; the functions run as replace_storage_ref does", () => {
	assert.match(
		SQL,
		/if not exists \(\s*select 1 from public\.storage_ref_columns\(\) c\s*where c\.table_name = p_table and c\.column_name = p_column\s*\) then\s*raise exception '%\.% is not a column storage_ref_columns\(\) lists', p_table, p_column\s*using errcode = '22023';/,
	);
	// The refusal comes before anything else reads the arguments.
	assert.ok(SQL.indexOf("is not a column storage_ref_columns() lists") < SQL.indexOf("from unnest(p_old, p_new)"));
	assert.equal(SQL.split(`SET "search_path" TO ''`).length - 1, 2);
	assert.match(OLD_SQL, /SET "search_path" TO ''/);
	assert.doesNotMatch(SQL, /security definer/i);
	// The service role alone may call them, as replace_storage_ref.
	for (const name of [...NEW_FUNCTIONS, "replace_storage_ref"]) {
		const granted = schemaPrivileges(name).split("\n");
		assert.equal(granted.length, 2, name);
		assert.match(granted[0], new RegExp(`^REVOKE ALL ON FUNCTION "public"\\."${name}"\\(.*\\) FROM PUBLIC;$`), name);
		assert.match(granted[1], new RegExp(`^GRANT ALL ON FUNCTION "public"\\."${name}"\\(.*\\) TO "service_role";$`), name);
	}
});

test("the HighLevel move rewrites through the helper, with every pair of the move in one call", () => {
	const relocate = read("integrations/highlevel/media-relocate.ts");
	assert.doesNotMatch(relocate, /rpc\("replace_storage_ref"/);
	// Each part's URLs (the listing's, then any its ledger rows saved) before its id.
	assert.match(
		relocate,
		/rewriteStorageRefs\(\s*supabase,\s*copies\.flatMap\(\(copy\) => \[\s*\[copy\.part\.url, copy\.newUrl\] as const,\s*\.\.\.\(savedUrls\.get\(copy\.part\.id\) \?\? \[\]\)[^\]]*?\.map\(\(saved\) => \[saved, copy\.newUrl\] as const\),\s*\[copy\.part\.id, copy\.newId\] as const,\s*\]\),\s*\{ userId: opts\.userId \},\s*\)/,
	);
	assert.match(relocate, /Moved, but could not update references: \$\{why\}\./);
	// The helper is server code: no client bundle reaches it except through these.
	assert.doesNotMatch(read("lib/storage/ref-rewrite.ts"), /^import (?!type )/m);
});

// ── The SQL, in Postgres (PGlite) ──────────────────────────────────────────

interface Pg {
	query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
	exec(sql: string): Promise<unknown>;
	close(): Promise<void>;
}

const PGLITE = process.env.PGLITE_ENTRY ?? "";

/** supabase-js's rpc as PostgREST answers it: named arguments, the error's code and message. */
function viaPostgrest(pg: Pg) {
	return {
		rpc: async (fn: string, args: Record<string, unknown> = {}) => {
			const names = Object.keys(args);
			const listing = fn === "storage_ref_columns";
			const sql = listing
				? "select table_name, column_name from public.storage_ref_columns()"
				: `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as v`;
			try {
				const { rows } = await pg.query(
					sql,
					names.map((n) => args[n]),
				);
				return { data: listing ? rows : rows[0]?.v, error: null };
			} catch (e) {
				const err = e as { code?: string; message?: string };
				return { data: null, error: { code: err.code ?? "", message: err.message ?? String(e) } };
			}
		},
	} as unknown as SupabaseClient;
}

test(
	"in Postgres: the same rows end the same way as replace_storage_ref once per pair, on text, varchar, text[] and jsonb",
	{ skip: existsSync(PGLITE) ? false : "PGLITE_ENTRY is not the path of @electric-sql/pglite's dist/index.js" },
	async () => {
		const { PGlite } = (await import(pathToFileURL(PGLITE).href)) as { PGlite: new () => Pg };
		const pg = new PGlite();
		const q = async (sql: string, params?: unknown[]) => (await pg.query(sql, params)).rows;
		const codeOf = async (sql: string, params?: unknown[]) => {
			try {
				await pg.query(sql, params);
				return null;
			} catch (e) {
				return (e as { code?: string }).code ?? "?";
			}
		};
		// Supabase's roles and default grants; then the three rewrites with the functions they call,
		// and four of the tables storage_ref_columns() lists, as the schema makes them (a key to a table
		// this test does not build is left out); then the schema's closing access rules.
		await pg.exec(SUPABASE_STUBS);
		await pg.exec(`
		  grant usage on schema public to anon, authenticated, service_role;
		  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
		`);
		await pg.exec(
			schemaFor({
				tables: ["external_media_transcripts", "source_user_groups", "shotstack_templates", "mcp_jobs"],
				functions: ["replace_storage_ref", ...NEW_FUNCTIONS],
			}),
		);
		await pg.exec(SCHEMA_ACCESS_RULES);
		// The order rows were written in (the tables' own ids are random); a stand-in for a listed
		// varchar column, which no listed table has today (avatar_clips.file_id is text there);
		// and one table the list does not name.
		await pg.exec(`
		  alter table public.external_media_transcripts add column n serial;
		  alter table public.source_user_groups add column n serial;
		  alter table public.shotstack_templates add column n serial;
		  alter table public.mcp_jobs add column n serial;
		  create table public.avatar_clips (n serial primary key, file_id varchar(64), url text);
		  create table public.unlisted_things (n serial primary key, note text);
		`);

		const OTHER = "99999999-8888-4777-8666-555555555555";
		const ID = "65f0aaaaaaaaaaaaaaaaaaaa";
		const NEW_ID = "65f0bbbbbbbbbbbbbbbbbbbb";
		const URL = "https://storage.googleapis.com/msgsndr/loc/media/0e1d2c3b-0001.mp4";
		const NEW_URL = "https://storage.googleapis.com/msgsndr/loc/media/0e1d2c3b-0002.mp4";
		// Regex characters in the old key, a replacement's & and $1 in the new: all literal.
		const KEY = `${U}/included/clips (1)/a+b.[x].mp4`;
		const NEW_KEY = `${U}/included/done & $1 (2)/a+b.[x].mp4`;
		const BASE = "https://proj.supabase.co/storage/v1/object/public/post-media/";
		// Longer names that start with the old value: never rewritten.
		const decoys = (x: string) => [`${x}c`, `${x}.bak`, `${x}/more`, `${x}-2`, `${x}_x`, `${x}~1`, `${x}%20`, `${x} copy`, `${x}(1)`];
		// The old value where it ends: rewritten.
		const ends = (x: string) => [x, `${x}?download=1`, `${x}#t=3`, `"${x}"`, `${x},`, `x/${x}`];

		for (const v of [ID, KEY, ...decoys(ID), ...decoys(KEY), "unrelated"]) {
			await q("insert into public.external_media_transcripts (provider, filename, provider_file_id, parts_json) values ('highlevel', 'clip.mp4', $1, $2)", [
				v,
				JSON.stringify({ parts: [{ fileId: v, url: v === ID ? URL : `${BASE}${v}` }] }),
			]);
			await q("insert into public.avatar_clips (file_id, url) values ($1, $2)", [v.slice(0, 64), v === ID ? URL : null]);
		}
		for (const v of [...ends(ID), ...ends(URL), ...ends(KEY), ...ends(`${BASE}${KEY}`), ...decoys(URL), ...decoys(`${BASE}${KEY}`)]) {
			await q("insert into public.shotstack_templates (user_id, name, edit, thumbnail_url, source_path) values ($3, 'Template', $1, $2, $2)", [JSON.stringify({ src: v, keep: ["x", v] }), v, U]);
		}
		// One row holding the URL and the id, in a key and quoted the way JSON writes them.
		await q("insert into public.shotstack_templates (user_id, name, edit, thumbnail_url) values ($3, 'Template', $1, $2)", [
			JSON.stringify({ [ID]: URL, note: `"${ID}" said \\ "${URL}"`, near: `${ID}c` }),
			`${URL}?id=${ID}`,
			U,
		]);
		await q("insert into public.source_user_groups (user_id, provider, file_ids) values ('u', 'highlevel', $1), ('u', 'highlevel', $2), ('u', 'highlevel', $3)", [
			[ID, "other", `${ID}c`],
			[KEY, `${BASE}${KEY}`, `${KEY}.bak`],
			[`a "quoted" ${ID}`, URL],
		]);
		for (const user of [U, OTHER]) {
			await q("insert into public.mcp_jobs (user_id, tool, result) values ($1, 'generate_run', $2)", [user, JSON.stringify({ url: URL, id: ID, key: KEY })]);
		}

		const TABLES: Record<string, string[]> = {
			external_media_transcripts: ["provider_file_id", "parts_json"],
			source_user_groups: ["file_ids"],
			shotstack_templates: ["edit", "thumbnail_url", "source_path"],
			avatar_clips: ["file_id", "url"],
			mcp_jobs: ["user_id", "result"],
		};
		const snapshot = async () => {
			const cells = new Map<string, unknown>();
			for (const [table, cols] of Object.entries(TABLES)) {
				for (const row of await q(`select n, ${cols.map((c) => `${c}::text as ${c}`).join(", ")} from public.${table} order by n`)) {
					for (const col of cols) cells.set(`${table}#${row.n}.${col}`, row[col]);
				}
			}
			return cells;
		};
		const changedCells = (a: Map<string, unknown>, b: Map<string, unknown>) => [...a.keys()].filter((k) => a.get(k) !== b.get(k)).sort();
		const start = await snapshot();

		for (const [label, pairs] of [
			["a HighLevel move, the URL then the id", [[URL, NEW_URL], [ID, NEW_ID]]],
			["an Included Storage move, the key then the URL", [[KEY, NEW_KEY], [`${BASE}${KEY}`, `${BASE}${NEW_KEY}`]]],
			["the same, the URL first", [[`${BASE}${KEY}`, `${BASE}${NEW_KEY}`], [KEY, NEW_KEY]]],
			["a pair whose new value holds the next pair's old one", [[URL, `${URL}?v=${ID}`], [ID, NEW_ID]]],
		] as Array<[string, StorageRefPair[]]>) {
			await pg.exec("begin");
			for (const [from, to] of pairs) await q("select * from public.replace_storage_ref($1, $2, $3)", [from, to, U]);
			const byOld = await snapshot();
			await pg.exec("rollback");
			await pg.exec("begin");
			const out = await rewriteStorageRefs(viaPostgrest(pg), pairs, { userId: U });
			const byNew = await snapshot();
			await pg.exec("rollback");

			const differ = [...byOld.keys()].filter((k) => byOld.get(k) !== byNew.get(k));
			assert.deepEqual(
				differ.map((k) => [k, byOld.get(k), byNew.get(k)]),
				[],
				`${label}: every cell as replace_storage_ref leaves it`,
			);
			const changed = changedCells(start, byNew);
			assert.ok(changed.length > 10, `${label}: ${changed.length} cells changed`);
			assert.equal(out.rowsUpdated, changed.length, `${label}: a row counts once per column`);
			assert.ok(!changed.some((k) => k.startsWith("mcp_jobs#2.")), `${label}: another user's jobs are untouched`);
		}

		// The decoys, the text[] elements and the row holding both values, after a HighLevel move.
		await pg.exec("begin");
		await rewriteStorageRefs(viaPostgrest(pg), [[URL, NEW_URL], [ID, NEW_ID]], { userId: U });
		const ids = (await q("select provider_file_id from public.external_media_transcripts order by n")).map((r) => r.provider_file_id);
		assert.deepEqual(ids, [NEW_ID, KEY, ...decoys(ID), ...decoys(KEY), "unrelated"]);
		assert.deepEqual(
			(await q("select file_ids::text as v from public.source_user_groups order by n")).map((r) => r.v),
			[`{${NEW_ID},other,${ID}c}`, `{"${KEY}","${BASE}${KEY}","${KEY}.bak"}`, `{"a \\"quoted\\" ${NEW_ID}",${NEW_URL}}`],
		);
		const both = (await q("select edit, thumbnail_url from public.shotstack_templates where thumbnail_url like $1", [`${NEW_URL}?id=%`]))[0];
		assert.deepEqual(both, {
			edit: { [NEW_ID]: NEW_URL, note: `"${NEW_ID}" said \\ "${NEW_URL}"`, near: `${ID}c` },
			thumbnail_url: `${NEW_URL}?id=${NEW_ID}`,
		});
		assert.equal((await q("select file_id from public.avatar_clips order by n"))[0].file_id, NEW_ID);
		assert.deepEqual(
			await q("select format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = 'public.avatar_clips'::regclass and attname = 'file_id'"),
			[{ type: "character varying(64)" }],
			"varchar keeps its type",
		);
		const again = await rewriteStorageRefs(viaPostgrest(pg), [[URL, NEW_URL], [ID, NEW_ID]], { userId: U });
		assert.equal(again.rowsUpdated, 0, "a second run finds nothing left: a failure part way is finished by running again");
		await pg.exec("rollback");

		// Refusals.
		const column = "select public.replace_storage_ref_column($1, $2, $3, $4)";
		assert.equal(await codeOf(column, ["unlisted_things", "note", [ID], [NEW_ID]]), "22023");
		assert.equal(await codeOf(column, ["mcp_jobs", "result", [ID], [NEW_ID]]), "22023", "jobs only through the owner's function");
		assert.equal(await codeOf(column, ["shotstack_templates; drop table public.mcp_jobs; --", "edit", [ID], [NEW_ID]]), "22023");
		assert.equal(await codeOf(column, ["shotstack_templates", "edit", [ID, URL], [NEW_ID]]), "22023", "pairs of two lengths");
		const many = Array.from({ length: 101 }, (_, i) => `n${i}`);
		assert.equal(await codeOf(column, ["shotstack_templates", "edit", many, many.map((x) => `${x}x`)]), "22023", "101 pairs");
		assert.deepEqual(await snapshot(), start, "a refusal changes nothing");

		// Granted as replace_storage_ref: the service role, never a signed-in user.
		for (const role of ["anon", "authenticated"]) {
			await pg.exec(`set role ${role}`);
			const refused = [
				await codeOf(column, ["shotstack_templates", "edit", [ID], [NEW_ID]]),
				await codeOf("select public.replace_storage_ref_job_results($1, $2, $3)", [[ID], [NEW_ID], U]),
			];
			await pg.exec("reset role");
			assert.deepEqual(refused, ["42501", "42501"], role);
		}
		const settings = await q(
			"select proname, proconfig::text as config, prosecdef from pg_proc where proname in ('replace_storage_ref', 'replace_storage_ref_column', 'replace_storage_ref_job_results') order by proname",
		);
		assert.deepEqual(
			settings.map((r) => [r.proname, r.config, r.prosecdef]),
			[
				["replace_storage_ref", '{"search_path=\\"\\""}', false],
				["replace_storage_ref_column", '{"search_path=\\"\\""}', false],
				["replace_storage_ref_job_results", '{"search_path=\\"\\""}', false],
			],
		);
		await pg.close();
	},
);
