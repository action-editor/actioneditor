import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { splitSqlStatements, sqlBatches } from "../lib/setup/sql-batches";

// Function bodies, quotes and comments keep their semicolons.
const sample = `SET statement_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);
-- a comment; with a semicolon
CREATE FUNCTION a() RETURNS int LANGUAGE sql AS $$ select 1; select 2; $$;
CREATE FUNCTION b() RETURNS void LANGUAGE plpgsql AS $fn$ begin perform 1; end $fn$;
COMMENT ON TABLE t IS 'it''s; fine';
CREATE TABLE "x;y" (id int);
/* block; comment */ INSERT INTO t VALUES ('a;b');
SET LOCAL lock_timeout = 0;`;
const st = splitSqlStatements(sample);
assert.equal(st.length, 6, st.join("\n---\n"));
assert.match(st[0], /^-- a comment; with a semicolon\nCREATE FUNCTION a\(\).*\$\$;$/s);
assert.match(st[1], /^CREATE FUNCTION b\(\).*\$fn\$;$/s);
assert.equal(st[2], "COMMENT ON TABLE t IS 'it''s; fine';");
assert.equal(st[3], 'CREATE TABLE "x;y" (id int);');
assert.equal(st[5], "SET LOCAL lock_timeout = 0;", "SET LOCAL is kept: only the dump's session settings go");

// Batches keep every statement, in order, within the size.
const batches = sqlBatches(sample, 120);
assert.equal(batches.join("\n\n"), st.join("\n\n"));

// The real file: every function body comes through whole.
const schema = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
const all = splitSqlStatements(schema);
const fns = all.filter((s) => /^CREATE OR REPLACE FUNCTION /m.test(s));
assert.equal(fns.length, (schema.match(/^CREATE OR REPLACE FUNCTION /gm) ?? []).length);
assert.ok(fns.every((s) => /\$[A-Za-z_]*\$;$/.test(s)));
assert.ok(!all.some((s) => /^SET (statement_timeout|check_function_bodies)/.test(s)));
for (const b of sqlBatches(schema)) assert.ok(b.length <= 120_000 || !b.includes("\n\n"));
console.log("setup-sql-batches: ok");
