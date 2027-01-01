/**
 * What test/sql/run.sh checks, and a mark of each as it is now: the database functions, by their newest definition
 * among supabase/schema.sql and the migrations after it, and the tables they work on, by every statement that makes or
 * changes them. `node test/sql/checked.mjs --write` keeps the marks in checked.json (run.sh does it when everything
 * passed); test/sql-checked.test.ts compares them.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
export const CHECKED = join(import.meta.dirname, "checked.json");

export const FUNCTIONS = [
	"hold_workflow_charge", "begin_paid_ai_call", "end_paid_ai_call", "workflow_paid_month",
	"hold_paid_run", "paid_run_standing", "end_stopped_paid_runs", "paid_way_runs", "too_many_lost_runs", "paid_way_state", "open_paid_way", "paid_run_of", "settle_paid_run",
	"hold_workflow_run", "paid_account_load",
	"charge_workflow_run", "hold_paid_order",
];
export const TABLES = ["paid_runs", "ghl_workflow_paid"];

const markOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The statements of a file that make or change a table or its indexes, without comments and the bodies of functions. */
function tableStatements(sql) {
	const bare = sql.replace(/(\$\w*\$)[\s\S]*?\1/g, "").replace(/--.*$/gm, "").replace(/\s+/g, " ");
	return bare.split(";").map((s) => s.trim()).filter((s) => /^(create|alter|drop) (unique )?(table|index)\b/i.test(s));
}

/** Name → its mark. A function's body is the same text in a migration and in schema.sql; a table's statements are not, so run.sh is due after the two are made one. */
export function marks() {
	const migrations = readdirSync(join(ROOT, "supabase/migrations")).filter((f) => f.endsWith(".sql")).sort();
	const oldestFirst = ["supabase/schema.sql", ...migrations.map((f) => `supabase/migrations/${f}`)].map((f) => readFileSync(join(ROOT, f), "utf8"));
	const bodyOf = (name) => {
		const made = new RegExp(`create or replace function "?public"?\\."?${name}"?\\s*\\([\\s\\S]*?\\bas (\\$\\w*\\$)([\\s\\S]*?)\\1`, "i");
		return oldestFirst.map((sql) => made.exec(sql)?.[2]).findLast((b) => b !== undefined);
	};
	const statements = oldestFirst.flatMap(tableStatements);
	// Its indexes are named after it.
	const madeOf = (name) => statements.filter((s) => new RegExp(`\\b${name}`).test(s)).join(";\n") || undefined;
	return Object.fromEntries(
		[...FUNCTIONS.map((name) => [name, bodyOf(name)?.trim()]), ...TABLES.map((name) => [name, madeOf(name)])].map(([name, text]) => {
			if (text === undefined) throw new Error(`no definition of ${name} found`);
			return [name, markOf(text)];
		}),
	);
}

if (process.argv[2] === "--write") writeFileSync(CHECKED, `${JSON.stringify(marks(), null, "\t")}\n`);
