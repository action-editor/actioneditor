/**
 * The database as tests read it: supabase/schema.sql, the one file the whole schema is in
 * (written by scripts/tanstack/schema-file.mjs in pg_dump's style: every name double-quoted,
 * keywords in capitals, one statement per blank-line-separated block).
 *
 * A test asks for the statements about one table or function instead of reading the file whole,
 * so what it checks stays next to what it names. Migrations newer than the file (supabase/migrations/,
 * empty when the file is current) are read by their own name as before.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA_PATH = join(import.meta.dirname, "../../supabase/schema.sql");
export const SCHEMA_SQL = readFileSync(SCHEMA_PATH, "utf8");

/** The schema part of the file: before the bucket, singleton and reference rows and the closing privileges. */
const STRUCTURE = SCHEMA_SQL.slice(0, SCHEMA_SQL.indexOf("\n-- Storage buckets"));

/** Top-level statements, in file order. A function body's `$$ … $$` (or `$_$`, `$tag$`) keeps its blank lines. */
export const SCHEMA_STATEMENTS: string[] = (() => {
	const out: string[] = [];
	let current: string[] = [];
	let quote: string | null = null;
	for (const line of STRUCTURE.split("\n")) {
		for (const m of line.matchAll(/\$[A-Za-z_]*\$/g)) {
			if (quote === null) quote = m[0];
			else if (quote === m[0]) quote = null;
		}
		if (line.trim() === "" && quote === null) {
			if (current.length) out.push(current.join("\n"));
			current = [];
		} else current.push(line);
	}
	if (current.length) out.push(current.join("\n"));
	return out;
})();

const named = (name: string) => `"public"."${name}"`;

/** `CREATE OR REPLACE FUNCTION "public"."<name>"(…) … ;` for every overload, joined. Fails when there is none. */
export function schemaFunction(name: string): string {
	const found = SCHEMA_STATEMENTS.filter((s) => s.startsWith(`CREATE OR REPLACE FUNCTION ${named(name)}(`));
	assert.ok(found.length > 0, `schema.sql defines the function ${name}`);
	return found.join("\n\n");
}

/** `CREATE TABLE IF NOT EXISTS "public"."<name>" (…);` alone. Fails when the table is not in the schema. */
export function schemaTable(name: string): string {
	const found = SCHEMA_STATEMENTS.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${named(name)} (`));
	assert.ok(found, `schema.sql creates the table ${name}`);
	return found;
}

/** Whether the schema has the table at all (for "this table is gone" checks). */
export function schemaHasTable(name: string): boolean {
	return SCHEMA_STATEMENTS.some((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS ${named(name)} (`));
}

/** Whether the schema has a function of this name. */
export function schemaHasFunction(name: string): boolean {
	return SCHEMA_STATEMENTS.some((s) => s.startsWith(`CREATE OR REPLACE FUNCTION ${named(name)}(`));
}

/** The table's column names, in order. */
export function schemaColumns(name: string): string[] {
	return schemaTable(name)
		.split("\n")
		.slice(1)
		.map((line) => /^\s+"([^"]+)" /.exec(line)?.[1])
		.filter((c): c is string => Boolean(c));
}

/** One column's definition line (`"col" "text" DEFAULT … NOT NULL`), without the trailing comma. */
export function schemaColumn(table: string, column: string): string {
	const line = schemaTable(table)
		.split("\n")
		.find((l) => l.trimStart().startsWith(`"${column}" `));
	assert.ok(line, `schema.sql has the column ${table}.${column}`);
	return line.trim().replace(/,$/, "");
}

/**
 * Everything the schema says about a table, joined: its CREATE TABLE, then each ALTER TABLE
 * (keys, constraints, row level security), index, policy, trigger and comment that names it.
 */
export function schemaTableStatements(name: string): string {
	const n = named(name);
	const about = (s: string) =>
		s.startsWith(`CREATE TABLE IF NOT EXISTS ${n} (`) ||
		s.startsWith(`ALTER TABLE ONLY ${n}\n`) ||
		s.startsWith(`ALTER TABLE ONLY ${n} `) ||
		s.startsWith(`ALTER TABLE ${n} `) ||
		s.startsWith(`ALTER TABLE ${n}\n`) ||
		(/^CREATE (UNIQUE )?INDEX /.test(s) && s.includes(` ON ${n} `)) ||
		(/^CREATE POLICY /.test(s) && s.includes(` ON ${n} `)) ||
		(/^CREATE OR REPLACE TRIGGER /.test(s) && s.includes(` ON ${n} `)) ||
		s.startsWith(`COMMENT ON TABLE ${n} `) ||
		s.startsWith(`COMMENT ON COLUMN ${n}.`);
	const found = SCHEMA_STATEMENTS.filter(about);
	assert.ok(found.length > 0, `schema.sql has the table ${name}`);
	return found.join("\n\n");
}

/** The `CREATE [UNIQUE] INDEX "<name>" …;` statement. */
export function schemaIndex(name: string): string {
	const found = SCHEMA_STATEMENTS.find((s) => new RegExp(`^CREATE (UNIQUE )?INDEX "${name}" `).test(s));
	assert.ok(found, `schema.sql has the index ${name}`);
	return found;
}

/**
 * Every `GRANT …` / `REVOKE …` line that names the table or function `"public"."<name>"`, from
 * the whole file, each once. Empty when nothing is granted on it by name. (anon and authenticated
 * lose everything in `public` at the end of the file, so a name they are granted here is the leak.)
 */
export function schemaPrivileges(name: string): string {
	const n = named(name);
	const lines = SCHEMA_SQL.split("\n").filter(
		(l) => /^(GRANT|REVOKE) /.test(l) && (l.includes(` ${n} `) || l.includes(` ${n}(`)),
	);
	return [...new Set(lines)].join("\n");
}

/** Whether row level security is on for the table. */
export function schemaHasRls(name: string): boolean {
	return SCHEMA_STATEMENTS.includes(`ALTER TABLE ${named(name)} ENABLE ROW LEVEL SECURITY;`);
}

/**
 * The table's reference rows: its `INSERT INTO "public"."<name>" VALUES … ON CONFLICT DO NOTHING;`
 * near the end of the file, whole. Fails when the file carries no rows for the table.
 */
export function schemaRows(name: string): string {
	const start = SCHEMA_SQL.indexOf(`\nINSERT INTO ${named(name)} VALUES\n`);
	assert.ok(start >= 0, `schema.sql has reference rows for ${name}`);
	const end = SCHEMA_SQL.indexOf(" ON CONFLICT DO NOTHING;\n", start);
	assert.ok(end >= 0, `the reference rows for ${name} end`);
	return SCHEMA_SQL.slice(start + 1, end + " ON CONFLICT DO NOTHING;".length);
}

/**
 * The statements a throwaway Postgres (PGlite) needs before any of the schema's own: Supabase's
 * roles, and the schemas it keeps extensions and its own tables in.
 */
export const SUPABASE_STUBS = `
DO $do$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $do$;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT NULL::text $$;
`;

/**
 * The file's last block: anon and authenticated lose every table, sequence and function in
 * `public`, and the service role is granted each function. Run it after the statements under
 * test, as the file does, to see what a signed-in client may reach.
 */
export const SCHEMA_ACCESS_RULES: string = SCHEMA_SQL.slice(SCHEMA_SQL.indexOf("\n-- Access rules:") + 1);

/**
 * What a throwaway Postgres (PGlite) needs to have these tables and functions as the schema makes
 * them, in file order, after SUPABASE_STUBS:
 * - each table's CREATE TABLE, keys, checks, indexes, row level security, policies, comments and
 *   grants; a foreign key only when the table it points to is asked for too (or is auth.users);
 * - each trigger on those tables, with the function it runs;
 * - each function asked for, every `public` function one of them calls, and their grants;
 * - each enum type one of them names.
 * Left out: an index that needs an extension (an operator class from `extensions`, hnsw, ivfflat),
 * a trigger that runs a function outside `public`, and every policy when `policies` is false (a
 * policy that reads a table not asked for cannot be created).
 * Function bodies are not checked when they are created, as in the file itself.
 */
export function schemaFor(opts: { tables?: string[]; functions?: string[]; policies?: boolean }): string {
	const tables = opts.tables ?? [];
	for (const t of tables) schemaTable(t);
	const isTable = (s: string, t: string) => {
		const n = named(t);
		return (
			s.startsWith(`CREATE TABLE IF NOT EXISTS ${n} (`) ||
			s.startsWith(`ALTER TABLE ONLY ${n}\n`) ||
			s.startsWith(`ALTER TABLE ONLY ${n} `) ||
			s.startsWith(`ALTER TABLE ${n}\n`) ||
			s.startsWith(`ALTER TABLE ${n} `) ||
		s.startsWith(`ALTER TABLE ${n}\n`) ||
			(/^CREATE (UNIQUE )?INDEX /.test(s) && s.includes(` ON ${n} `)) ||
			(/^CREATE POLICY /.test(s) && s.includes(` ON ${n} `)) ||
			(/^CREATE OR REPLACE TRIGGER /.test(s) && s.includes(` ON ${n} `)) ||
			s.startsWith(`COMMENT ON TABLE ${n} `) ||
			s.startsWith(`COMMENT ON COLUMN ${n}.`) ||
			s.startsWith(`GRANT ALL ON TABLE ${n} `)
		);
	};
	const kept = (s: string) => {
		const target = /FOREIGN KEY \([^)]*\) REFERENCES "(\w+)"\."(\w+)"/.exec(s);
		if (target && !(target[1] === "public" ? tables.includes(target[2]) : `${target[1]}.${target[2]}` === "auth.users")) return false;
		if (/^CREATE (UNIQUE )?INDEX /.test(s) && /"extensions"\.|USING "(hnsw|ivfflat)"/.test(s)) return false;
		if (/^CREATE POLICY /.test(s) && opts.policies === false) return false;
		if (/^CREATE OR REPLACE TRIGGER /.test(s) && !/ EXECUTE FUNCTION "public"\."\w+"\(/.test(s)) return false;
		return true;
	};
	const aboutTables = SCHEMA_STATEMENTS.filter((s) => tables.some((t) => isTable(s, t)) && kept(s));

	// The functions: asked for, run by a trigger, then whatever those call in `public`.
	const functions = new Set<string>();
	const pending = [...(opts.functions ?? [])];
	for (const s of aboutTables) {
		const run = /^CREATE OR REPLACE TRIGGER .* EXECUTE FUNCTION "public"\."(\w+)"\(/s.exec(s);
		if (run) pending.push(run[1]);
	}
	while (pending.length) {
		const name = pending.pop() as string;
		if (functions.has(name)) continue;
		functions.add(name);
		for (const m of schemaFunction(name).matchAll(/(?:\bpublic|"public")\."?(\w+)"?\(/g)) {
			if (!functions.has(m[1]) && schemaHasFunction(m[1])) pending.push(m[1]);
		}
	}
	const isFunction = (s: string) => {
		const m = /^(?:CREATE OR REPLACE FUNCTION|(?:REVOKE|GRANT) ALL ON FUNCTION) "public"\."(\w+)"\(/.exec(s);
		return Boolean(m && functions.has(m[1]));
	};

	const picked = SCHEMA_STATEMENTS.filter((s) => isFunction(s) || (tables.some((t) => isTable(s, t)) && kept(s)));
	const text = picked.join("\n");
	const types = SCHEMA_STATEMENTS.filter((s) => {
		const m = /^CREATE TYPE "public"\."(\w+)" /.exec(s);
		return Boolean(m && (text.includes(`"public"."${m[1]}"`) || new RegExp(`\\bpublic\\.${m[1]}\\b`).test(text)));
	});
	return ["SET check_function_bodies = false;", ...types, ...picked].join("\n\n");
}
