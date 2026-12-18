import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { SCHEMA_STATEMENTS, schemaColumn, schemaFor, schemaFunction, schemaIndex, schemaTableStatements, SUPABASE_STUBS } from "./helpers/schema-sql";

/**
 * mcp_jobs' external-generation columns in supabase/schema.sql: three nullable text columns and
 * two partial indexes for a job that runs on a person's own AI account. This pins what the schema
 * has for them and that no other job's row is in either index.
 *
 * The last test builds the table in PGlite from the schema's own statements, when PGLITE_ENTRY is
 * the path of @electric-sql/pglite's dist/index.js (not a dependency of this repo).
 */

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const COLUMNS = ["external_provider", "external_request_id", "external_token"];

/** Everything the schema says about mcp_jobs, one statement each (none of them holds a blank line). */
const STATEMENTS = schemaTableStatements("mcp_jobs").split("\n\n");

test("three columns, all text, null, with no default, no check and no reference", () => {
	for (const column of COLUMNS) {
		assert.equal(schemaColumn("mcp_jobs", column), `"${column}" "text"`, `${column} is plain nullable text`);
	}
	// No constraint names one: neither in the table nor added after it.
	const constraints = SCHEMA_STATEMENTS.filter((s) => /^(CREATE TABLE IF NOT EXISTS|ALTER TABLE( ONLY)?) "public"\."mcp_jobs"\s/.test(s))
		.join("\n")
		.split("\n")
		.filter((line) => /^\s+(ADD )?CONSTRAINT /.test(line));
	assert.equal(constraints.length, 3, "the status check, the pin kind check and the primary key");
	for (const line of constraints) assert.doesNotMatch(line, /"external_/, line.trim());
});

test("no trigger on mcp_jobs reads the columns: no work is added to every job write", () => {
	const triggers = STATEMENTS.filter((s) => s.startsWith("CREATE OR REPLACE TRIGGER "));
	assert.ok(triggers.length > 0, "the table's triggers are read");
	for (const trigger of triggers) {
		assert.doesNotMatch(trigger, /external_/, trigger);
		const run = / EXECUTE FUNCTION "public"\."(\w+)"\(\);$/.exec(trigger)?.[1];
		assert.ok(run, trigger);
		assert.doesNotMatch(schemaFunction(run), /external_(provider|request_id|token)/, run);
	}
});

test("both indexes are partial, so no other job's row is in either", () => {
	assert.equal(
		schemaIndex("idx_mcp_jobs_external_token"),
		'CREATE UNIQUE INDEX "idx_mcp_jobs_external_token" ON "public"."mcp_jobs" USING "btree" ("external_token") WHERE ("external_token" IS NOT NULL);',
	);
	assert.equal(
		schemaIndex("idx_mcp_jobs_external_running"),
		`CREATE INDEX "idx_mcp_jobs_external_running" ON "public"."mcp_jobs" USING "btree" ("updated_at") WHERE (("status" = 'running'::"text") AND ("external_provider" IS NOT NULL));`,
	);
	const indexes = STATEMENTS.filter((s) => /^CREATE (UNIQUE )?INDEX /.test(s) && /"external_/.test(s));
	assert.equal(indexes.length, 2, "no other index reads the columns");
});

test("the code marks a job with the stamp as well, so it does not wait for the columns", () => {
	const job = read("lib/generators/external-job.ts");
	assert.match(job, /external_provider: provider, external_token: token/, "the insert names the columns");
	assert.match(job, /columnMissing\(error\)/, "and falls back when they are refused");
	assert.match(job, /stamp\.token = token/, "with the token in the stamp");
	// No shared query reads the columns: a missing column cannot fail another job's read.
	for (const file of ["lib/mcp/job-staleness.ts", "lib/mcp/tools/jobs.ts", "lib/mcp/job-cancel.ts", "lib/mcp/job-pause.ts", "app/api/worker/pending/route.ts"]) {
		assert.doesNotMatch(read(file), /external_(provider|request_id|token)/, `${file} reads the stamp, not a column`);
	}
});

// ── The SQL, in Postgres (PGlite) ──────────────────────────────────────────

interface Pg {
	query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
	exec(sql: string): Promise<unknown>;
	close(): Promise<void>;
}

const PGLITE = process.env.PGLITE_ENTRY ?? "";

test(
	"in Postgres: the columns are null unless written, one job per token, other jobs are in neither index",
	{ skip: existsSync(PGLITE) ? false : "PGLITE_ENTRY is not the path of @electric-sql/pglite's dist/index.js" },
	async () => {
		const { PGlite } = (await import(pathToFileURL(PGLITE).href)) as { PGlite: new () => Pg };
		const pg = new PGlite();
		const q = async (text: string, params?: unknown[]) => (await pg.query(text, params)).rows;
		const codeOf = async (text: string, params?: unknown[]) => {
			try {
				await pg.query(text, params);
				return null;
			} catch (e) {
				return (e as { code?: string }).code ?? "?";
			}
		};
		// The table as the schema makes it: its keys, indexes and triggers with the functions they run.
		await pg.exec(SUPABASE_STUBS);
		await pg.exec(schemaFor({ tables: ["mcp_jobs"] }));
		await pg.exec("insert into public.mcp_jobs (user_id, tool, status) values ('u1', 'generate_run', 'running'), ('u1', 'editor_add_text', 'pending')");

		const columns = await q(
			"select column_name, is_nullable, column_default, data_type from information_schema.columns where table_schema = 'public' and table_name = 'mcp_jobs' and column_name like 'external_%' order by 1",
		);
		assert.deepEqual(
			columns.map((c) => [c.column_name, c.is_nullable, c.column_default, c.data_type]),
			COLUMNS.map((c) => [c, "YES", null, "text"]),
		);
		assert.deepEqual(await q("select count(*)::int as n from public.mcp_jobs where external_provider is not null or external_token is not null"), [{ n: 0 }]);

		// Many rows without a token; one row per token.
		await pg.exec("insert into public.mcp_jobs (user_id, tool, status) values ('u2', 'generate_run', 'running')");
		assert.equal(
			await codeOf("insert into public.mcp_jobs (user_id, tool, status, external_provider, external_token) values ('u1', 'provider_generate', 'running', 'heygen', 'tok-1')"),
			null,
		);
		assert.equal(
			await codeOf("insert into public.mcp_jobs (user_id, tool, status, external_provider, external_token) values ('u2', 'provider_generate', 'running', 'higgsfield', 'tok-1')"),
			"23505",
			"a second job with the same token is refused",
		);
		// The triggers leave what the insert wrote.
		assert.deepEqual(await q("select external_provider, external_request_id, external_token from public.mcp_jobs where external_token is not null"), [
			{ external_provider: "heygen", external_request_id: null, external_token: "tok-1" },
		]);

		const indexes = await q(
			"select c.relname, i.indisunique, i.indisvalid, pg_get_expr(i.indpred, i.indrelid) as pred from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = 'public.mcp_jobs'::regclass and c.relname like 'idx_mcp_jobs_external_%' order by 1",
		);
		assert.deepEqual(
			indexes.map((i) => [i.relname, i.indisunique, i.indisvalid]),
			[
				["idx_mcp_jobs_external_running", false, true],
				["idx_mcp_jobs_external_token", true, true],
			],
		);
		assert.match(String(indexes[0]?.pred), /status = 'running'.*external_provider IS NOT NULL/s);
		assert.match(String(indexes[1]?.pred), /external_token IS NOT NULL/);
		await pg.close();
	},
);
