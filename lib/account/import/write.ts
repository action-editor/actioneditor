/**
 * Write one batch of an Account Data import's server rows back to the
 * signed-in account (POST /api/account/import). The rules a row passes are in
 * ./sections.ts; this file applies them:
 *
 * 1. Clean: the owner column and `me` columns become the account's id,
 *    `library` its media library; `drop` and credential columns go.
 * 2. Check: a row whose id is already another account's is skipped; a child
 *    row is kept only under a parent this account owns, and only when its id
 *    is free or already one of this account's children.
 *    A file a pipeline chose that is somebody else's, as in a backup of
 *    another account, stays on it by its address.
 * 3. Save: one upsert by id. When the batch fails, row by row; a row that
 *    fails on a reference (23503) is tried once more with its `refs` cleared.
 *
 * A row is merged, as the browser import merges: one with the same id is
 * replaced, nothing is deleted.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { type AccountSection, accountSection, isSecretColumn } from "@/lib/account/export/sections";
import { foreignFileIds, selectionByAddress, withWhoAdded } from "@/lib/pipeline/selection-names";
import { type ImportBatchResult, type ImportSpec, IMPORT_BATCH_ROWS, importSpec, isRowId } from "./sections";

type Row = Record<string, unknown>;

export class AccountImportError extends Error {}

function clean(row: Row, section: AccountSection, spec: ImportSpec, userId: string, libraryId: string | null): Row {
	const out: Row = {};
	for (const [column, value] of Object.entries(row)) {
		if (isSecretColumn(column) || spec.drop?.includes(column) || section.drop?.includes(column)) continue;
		if (!/^[a-z_][a-z0-9_]*$/.test(column)) continue;
		out[column] = value;
	}
	if (section.owner) out[section.owner] = userId;
	for (const column of spec.me ?? []) out[column] = userId;
	if (spec.library && libraryId) out[spec.library] = libraryId;
	return out;
}

async function select(supabase: SupabaseClient, table: string, columns: string, column: string, values: string[]): Promise<Row[]> {
	if (!values.length) return [];
	const { data, error } = await supabase.from(table).select(columns).in(column, values);
	if (error) throw new Error(`${table}: ${error.message}`);
	return (data ?? []) as unknown as Row[];
}

/** The ids among `ids` that are rows of `section` this account owns, through its parents for a child. */
async function ownedIds(supabase: SupabaseClient, section: AccountSection, ids: string[], userId: string): Promise<Set<string>> {
	if (!ids.length) return new Set();
	if (section.owner) {
		const rows = await select(supabase, section.table, `id, ${section.owner}`, "id", ids);
		return new Set(rows.filter((r) => r[section.owner as string] === userId).map((r) => String(r.id)));
	}
	const link = section.parent;
	const parent = link ? accountSection(link.section) : null;
	if (!link || !parent) return new Set();
	const rows = await select(supabase, section.table, `id, ${link.column}`, "id", ids);
	const parents = await ownedIds(supabase, parent, [...new Set(rows.map((r) => String(r[link.column])))], userId);
	return new Set(rows.filter((r) => parents.has(String(r[link.column]))).map((r) => String(r.id)));
}

/** Of `ids`, those already saved (by anyone). */
async function existingIds(supabase: SupabaseClient, table: string, ids: string[]): Promise<Set<string>> {
	return new Set((await select(supabase, table, "id", "id", ids)).map((r) => String(r.id)));
}

async function saveOne(supabase: SupabaseClient, table: string, row: Row, refs: string[]): Promise<boolean> {
	const { error } = await supabase.from(table).upsert(row, { onConflict: "id" });
	if (!error) return true;
	if (error.code === "23503" && refs.some((c) => row[c] != null)) {
		const cleared = { ...row };
		for (const c of refs) if (c in cleared) cleared[c] = null;
		const retry = await supabase.from(table).upsert(cleared, { onConflict: "id" });
		if (!retry.error) return true;
	}
	console.warn("[account/import]", table, row.id, error.code, error.message);
	return false;
}

/** Save one batch of one section's rows for `userId`. */
export async function importAccountRows(supabase: SupabaseClient, userId: string, sectionName: string, input: unknown): Promise<ImportBatchResult> {
	if (!userId) throw new AccountImportError("No account");
	const section = accountSection(sectionName);
	const spec = importSpec(sectionName);
	if (!section || !spec) throw new AccountImportError("That part of the file cannot be imported.");
	if (!Array.isArray(input)) throw new AccountImportError("No rows");
	if (input.length > IMPORT_BATCH_ROWS) throw new AccountImportError("Too many rows at once");

	const result: ImportBatchResult = { imported: 0, skipped: 0, failed: 0 };
	const libraryId = spec.library ? await ensureAccountLibraryId(supabase, userId) : null;
	const rows: Row[] = [];
	for (const raw of input) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw) || !isRowId((raw as Row).id)) {
			result.failed += 1;
			continue;
		}
		rows.push(clean(raw as Row, section, spec, userId, libraryId));
	}
	if (!rows.length) return result;

	// Ids already saved must be this account's own.
	const ids = rows.map((r) => String(r.id));
	const [existing, mine] = await Promise.all([existingIds(supabase, section.table, ids), ownedIds(supabase, section, ids, userId)]);
	let kept = rows.filter((r) => !existing.has(String(r.id)) || mine.has(String(r.id)));

	// A child goes only under a parent of this account's.
	const link = section.parent;
	if (link) {
		const parent = accountSection(link.section);
		const parents = parent
			? await ownedIds(supabase, parent, [...new Set(kept.map((r) => String(r[link.column] ?? "")).filter(isRowId))], userId)
			: new Set<string>();
		kept = kept.filter((r) => parents.has(String(r[link.column])));
	}
	result.skipped += rows.length - kept.length;
	if (!kept.length) return result;

	const settings = spec.settings;
	if (settings) {
		const chosen = kept.flatMap((r) => Object.values((r[settings] as { selectedFiles?: object } | null)?.selectedFiles ?? {}));
		const foreign = await foreignFileIds(supabase, { userId, prevSettings: {}, nextSettings: { selectedFiles: chosen } });
		kept = kept.map((r) => {
			const own = selectionByAddress(r[settings], foreign) as { selectedFiles?: Record<string, unknown> } | null | undefined;
			if (!own?.selectedFiles || typeof own.selectedFiles !== "object") return { ...r, [settings]: own };
			// Who put a file there is ours to say, not the file's.
			return { ...r, [settings]: { ...own, selectedFiles: withWhoAdded(own.selectedFiles, {}, null) } };
		});
	}

	const { error } = await supabase.from(section.table).upsert(kept, { onConflict: "id" });
	if (!error) {
		result.imported += kept.length;
		return result;
	}
	for (const row of kept) {
		if (await saveOne(supabase, section.table, row, spec.refs ?? [])) result.imported += 1;
		else result.failed += 1;
	}
	return result;
}
