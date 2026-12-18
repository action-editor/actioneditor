/**
 * Cuts supabase/schema.sql (a pg_dump plus additions, scripts/tanstack/schema-file.mjs)
 * into statements and groups them into batches that the setup step
 * (src/routes/api/setup/database.ts) sends one at a time.
 *
 * Statements end at a `;` outside quotes, dollar-quoted bodies and comments.
 * The dump's session settings (top-level `SET …;` and
 * `SELECT pg_catalog.set_config(…);`) are dropped: the function that runs
 * the batches sets what they set for the length of each call, so nothing
 * leaks into the pooled connection.
 */

export function splitSqlStatements(sql: string): string[] {
	const out: string[] = [];
	let start = 0;
	let i = 0;
	const n = sql.length;
	while (i < n) {
		const c = sql[i];
		if (c === "-" && sql[i + 1] === "-") {
			const end = sql.indexOf("\n", i);
			i = end === -1 ? n : end + 1;
		} else if (c === "/" && sql[i + 1] === "*") {
			const end = sql.indexOf("*/", i + 2);
			i = end === -1 ? n : end + 2;
		} else if (c === "'" || c === '"') {
			// '' and "" inside are escapes: skipping to the next quote twice handles them.
			const end = sql.indexOf(c, i + 1);
			i = end === -1 ? n : end + 1;
		} else if (c === "$") {
			const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64));
			if (tag) {
				const end = sql.indexOf(tag[0], i + tag[0].length);
				i = end === -1 ? n : end + tag[0].length;
			} else i++;
		} else if (c === ";") {
			const stmt = sql.slice(start, i + 1).trim();
			if (stmt && !isSessionSetting(stmt)) out.push(stmt);
			start = i + 1;
			i++;
		} else i++;
	}
	const rest = stripComments(sql.slice(start)).trim();
	if (rest) out.push(sql.slice(start).trim());
	return out;
}

function stripComments(s: string): string {
	return s.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function isSessionSetting(stmt: string): boolean {
	const s = stripComments(stmt).trim();
	return /^SET\s+(?!LOCAL\b)[a-z_]+\s*(=|TO)\s/i.test(s) || /^SELECT\s+pg_catalog\.set_config\(/i.test(s);
}

/** Statements grouped in order into batches of at most `maxBytes` (a single larger statement is its own batch). */
export function sqlBatches(sql: string, maxBytes = 120_000): string[] {
	const batches: string[] = [];
	let current = "";
	for (const stmt of splitSqlStatements(sql)) {
		if (current && current.length + stmt.length + 2 > maxBytes) {
			batches.push(current);
			current = "";
		}
		current += (current ? "\n\n" : "") + stmt;
	}
	if (current) batches.push(current);
	return batches;
}

/**
 * The one statement an install's owner asks AI Studio's assistant to apply:
 * a function only Cloud's server key may call, which runs one batch. It stays
 * after setup, so the /setup page can run later updates (lib/setup/upgrades.ts)
 * without the assistant: from then on, whoever holds the service-role key (or
 * SETUP_TOKEN, through /setup) can run SQL with it.
 *
 * Two locks: EXECUTE is taken from PUBLIC, anon and authenticated, and the
 * function itself refuses any caller whose request is not the service role's
 * (PostgREST's JWT claims), so a later grant by mistake still opens nothing.
 * supabase/schema.sql puts the same function
 * on installs that already have it.
 */
export const SETUP_FUNCTION_SQL = `create or replace function public.ae_setup_exec(batch text) returns void
language plpgsql security definer
set search_path = ''
set check_function_bodies = off
set client_min_messages = warning
set row_security = off
as $fn$ begin
	if coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', current_setting('request.jwt.claim.role', true), '') <> 'service_role' then
		raise exception 'ae_setup_exec runs only for the service role' using errcode = '42501';
	end if;
	execute batch;
end $fn$;
revoke all on function public.ae_setup_exec(text) from public, anon, authenticated;
grant execute on function public.ae_setup_exec(text) to service_role;`;
