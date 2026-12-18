/**
 * Read one page of one section of an account export
 * (lib/account/export/sections.ts). Every read is filtered by the account's
 * id, or by the ids of rows that are; nothing is read by a name the caller
 * sends except the section, which must be one of the listed ones.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fileTranscript, isTranscriptTable } from "@/lib/transcript/file";
import { type AccountSection, ACCOUNT_SECTIONS, accountSection, exportableRow } from "./sections";

type Row = Record<string, unknown>;

/** Rows asked of the database at a time. */
export const ACCOUNT_PAGE_ROWS = 100;
/** A page's rows as JSON stay under this, well inside the 4.5 MB a function may return. */
export const ACCOUNT_PAGE_BYTES = 3_000_000;
/** Parent ids named in one read of a child table. */
const PARENTS_PER_READ = 50;
/** Parents a child section looks under. */
const MAX_PARENTS = 5000;

export interface AccountPage {
	rows: Row[];
	/** Pass back to read on; null when the section is finished. */
	next: string | null;
}

/** Keep rows until the page is full by size; always at least one. */
function fit(rows: Row[]): Row[] {
	const out: Row[] = [];
	let bytes = 0;
	for (const row of rows) {
		const size = JSON.stringify(row).length;
		if (out.length && bytes + size > ACCOUNT_PAGE_BYTES) break;
		out.push(row);
		bytes += size;
	}
	return out;
}

async function page(
	supabase: SupabaseClient,
	section: AccountSection,
	filter: { column: string; value: string } | { column: string; values: string[] },
	offset: number,
): Promise<{ rows: Row[]; full: boolean }> {
	const columns = section.columns ?? "*";
	// library_items keeps a file's transcript (transcript_json), read like every other read of it.
	let query = isTranscriptTable(section.table) ? fileTranscript(supabase, section.table, columns) : supabase.from(section.table).select(columns);
	query = "values" in filter ? query.in(filter.column, filter.values) : query.eq(filter.column, filter.value);
	for (const column of section.order) query = query.order(column);
	const { data, error } = await query.range(offset, offset + ACCOUNT_PAGE_ROWS - 1);
	if (error) throw new Error(`${section.table}: ${error.message}`);
	const read = (data ?? []) as unknown as Row[];
	const kept = fit(read.map((r) => exportableRow(r, section)));
	// Fewer kept than read: the page filled by size, and the rest is read next.
	return { rows: kept, full: read.length === ACCOUNT_PAGE_ROWS || kept.length < read.length };
}

async function parentIds(supabase: SupabaseClient, userId: string, parent: AccountSection, key: string): Promise<string[]> {
	if (!parent.owner) throw new Error(`${parent.name} has no owner column`);
	const ids: string[] = [];
	for (let from = 0; from < MAX_PARENTS; from += 1000) {
		const { data, error } = await supabase.from(parent.table).select(key).eq(parent.owner, userId).order(key).range(from, from + 999);
		if (error) throw new Error(`${parent.table}: ${error.message}`);
		const rows = (data ?? []) as unknown as Row[];
		for (const r of rows) ids.push(String(r[key]));
		if (rows.length < 1000) break;
	}
	return ids;
}

/** One page of a section for this account. `cursor` is what the page before returned as `next`. */
export async function readAccountSection(supabase: SupabaseClient, userId: string, name: string, cursor = ""): Promise<AccountPage> {
	const section = accountSection(name);
	if (!section) throw new Error(`Unknown section: ${name}`);
	if (!userId) throw new Error("No account");
	if (section.owner) {
		const offset = Math.max(0, Number.parseInt(cursor, 10) || 0);
		const { rows, full } = await page(supabase, section, { column: section.owner, value: userId }, offset);
		return { rows, next: full && rows.length ? String(offset + rows.length) : null };
	}
	const link = section.parent;
	const parent = link ? accountSection(link.section) : null;
	if (!link || !parent) throw new Error(`${name} has no owner`);
	const ids = await parentIds(supabase, userId, parent, link.key ?? "id");
	const [groupText, offsetText] = cursor.split(":");
	let group = Math.max(0, Number.parseInt(groupText ?? "", 10) || 0);
	let offset = Math.max(0, Number.parseInt(offsetText ?? "", 10) || 0);
	// A group of parents with no rows is passed over, so a page is never empty unless the section is done.
	for (; group * PARENTS_PER_READ < ids.length; group++, offset = 0) {
		const values = ids.slice(group * PARENTS_PER_READ, (group + 1) * PARENTS_PER_READ);
		const { rows, full } = await page(supabase, section, { column: link.column, values }, offset);
		if (!rows.length) continue;
		if (full) return { rows, next: `${group}:${offset + rows.length}` };
		return { rows, next: (group + 1) * PARENTS_PER_READ < ids.length ? `${group + 1}:0` : null };
	}
	return { rows: [], next: null };
}

/** The sections an export reads, in order. */
export function accountSectionList(): Array<{ name: string; group: string }> {
	return ACCOUNT_SECTIONS.map((s) => ({ name: s.name, group: s.group }));
}
