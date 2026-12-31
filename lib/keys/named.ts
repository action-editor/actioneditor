/**
 * Several keys of one kind on one account, each with a name: "Client A" and "Mine", both Apify.
 *
 * Every store on the account keeps its keys the same way, one row each:
 *  - `connection`: which key it is. '' for the account's first, a short id for each added beside it.
 *    It never changes: a share (./shares.ts), a workflow link and a job under way name a key by it.
 *  - `name`: what the person calls it.
 *  - `parked`: kept, but not in use. The account's own work runs on the one that is not parked.
 *
 * One key per provider is in use at a time. Another takes its place only when the person says so:
 * removing the one in use leaves none in use, since the others may bill another account.
 *
 * Until migration 20270104100000 is applied there is one key per provider, and it reads and saves as before.
 *
 * fRedirect keeps its own several connections in the same table (integrations/fredirect); nothing here is for them.
 *
 * Server only.
 */
import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isComputeProviderId } from "@/lib/compute/providers";
import { isOwnKeyProviderId } from "@/lib/llm/own-keys/uses";
import { NamedKeyError, nameFor, nameOfAdded, type SaveAs } from "./key-names";
import { serviceKey } from "./service-keys";
import { isGeneratorKeyProvider } from "./shareable";

export { NamedKeyError, type SaveAs };

export type KeyTable = "user_llm_keys" | "compute_connections" | "user_provider_credentials";

type DbError = { code?: string; message?: string } | null | undefined;
type Row = Record<string, unknown>;

/** One key of an account. `connection` null: whichever one is in use. */
export interface KeyRef {
	ownerId: string;
	connection: string | null;
}

/** What every row has beside its store's own columns; absent before the migration. */
export interface NamedColumns {
	user_id?: string;
	provider?: string;
	connection?: string | null;
	name?: string | null;
	parked?: boolean | null;
}

/** The table a provider's keys on the account are kept in; null when it keeps none, or keeps them its own way. */
export function keyTableOf(provider: string): KeyTable | null {
	if (isOwnKeyProviderId(provider)) return "user_llm_keys";
	if (isComputeProviderId(provider)) return "compute_connections";
	return isGeneratorKeyProvider(provider) || serviceKey(provider) ? "user_provider_credentials" : null;
}

/** A column this code asks for is not there: the migration has not been applied. */
export function columnMissing(error: DbError): boolean {
	return !!error && (error.code === "42703" || error.code === "PGRST204");
}

/** What a sealed key is bound to. A first key's is as it was before keys had names. */
export const keyAad = (userId: string, provider: string, connection: string) => (connection ? `${userId}:${provider}:${connection}` : `${userId}:${provider}`);

/** The rows of these accounts, at one provider or all of them. The caller names its store's columns. */
export async function readKeyRows<T>(
	db: SupabaseClient,
	table: KeyTable,
	userIds: readonly string[],
	provider: string | null,
	columns: string,
): Promise<{ rows: Array<T & NamedColumns>; error: DbError }> {
	const read = async (cols: string) => {
		const q = db.from(table).select(cols);
		const mine = userIds.length === 1 ? q.eq("user_id", userIds[0]) : q.in("user_id", [...userIds]);
		return provider === null ? await mine : await mine.eq("provider", provider);
	};
	let got = await read(`${columns}, connection, name, parked`);
	if (columnMissing(got.error)) got = await read(table === "user_provider_credentials" ? `${columns}, connection` : columns);
	return { rows: (got.data ?? []) as unknown as Array<T & NamedColumns>, error: got.error };
}

/** The key in use among one account's rows at one provider. */
export function inUse<T extends NamedColumns>(rows: readonly T[]): T | null {
	// Two can be unparked for a moment while another is chosen: the same one is always read.
	return rows.filter((r) => r.parked !== true).sort((a, b) => ((a.connection ?? "") < (b.connection ?? "") ? -1 : 1))[0] ?? null;
}

export function pickKey<T extends NamedColumns>(rows: readonly T[], connection: string | null): T | null {
	return connection === null ? inUse(rows) : (rows.find((r) => (r.connection ?? "") === connection) ?? null);
}

/** One key's row, or null. Throws what the database said. */
export async function readKeyRow<T>(db: SupabaseClient, table: KeyTable, ref: KeyRef, provider: string, columns: string): Promise<{ row: (T & NamedColumns) | null; error: DbError }> {
	const { rows, error } = await readKeyRows<T>(db, table, [ref.ownerId], provider, columns);
	return { row: error ? null : pickKey(rows, ref.connection), error };
}

/** Narrows an update or a delete to one key's row. Before the migration there is only one. */
export function onlyKey<Q extends { eq(column: string, value: string): Q }>(q: Q, userId: string, provider: string, row: NamedColumns): Q {
	const own = q.eq("user_id", userId).eq("provider", provider);
	return typeof row.connection === "string" ? own.eq("connection", row.connection) : own;
}

const fail = (what: string, error: DbError): never => {
	if (columnMissing(error)) throw new NamedKeyError("This site keeps one key of each kind until its database is updated (/admin → Database).", 503);
	throw new Error(`${what}: ${error?.message ?? "database error"}`);
};

/**
 * Keeps a key its provider has accepted. `columns` gives the store's own columns for the key's
 * connection, which the sealed secret is bound to. Returns which key it is and whether it is in use.
 */
export async function saveKeyRow(
	db: SupabaseClient,
	table: KeyTable,
	userId: string,
	provider: string,
	as: SaveAs,
	columns: (connection: string) => Row,
): Promise<{ connection: string; inUse: boolean }> {
	const { rows, error } = await readKeyRows<Row>(db, table, [userId], provider, "user_id, provider");
	if (error) throw Object.assign(new Error(error.message ?? "database error"), { code: error.code });
	const adding = as.connection === undefined && as.name !== undefined;
	const there = adding ? null : pickKey(rows, as.connection ?? null);
	if (as.connection !== undefined && !there) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	if (there) {
		const connection = there.connection ?? "";
		const set = await onlyKey(db.from(table).update(columns(connection)), userId, provider, there);
		if (set.error) fail("Could not save the key", set.error);
		return { connection, inUse: there.parked !== true };
	}
	const name = nameOfAdded(rows, as.name);
	const connection = rows.length ? randomBytes(5).toString("hex") : "";
	const use = !inUse(rows) || as.use !== false;
	const made = await db.from(table).insert({
		user_id: userId,
		provider,
		...columns(connection),
		// A first key without a name is a row as it was before keys had names.
		...(connection || table === "user_provider_credentials" ? { connection } : {}),
		...(name ? { name } : {}),
		// Added out of use, then chosen: the one in use until now is never without a successor.
		...(connection ? { parked: true } : {}),
	});
	if (made.error) fail("Could not save the key", made.error);
	if (connection && use) await chooseKey(db, userId, provider, connection);
	return { connection, inUse: use };
}

/** Runs the account's own work at a provider on this key. The others stay, out of use. */
export async function chooseKey(db: SupabaseClient, userId: string, provider: string, connection: string): Promise<void> {
	const table = tableOrThrow(provider);
	const { rows, error } = await readKeyRows<Row>(db, table, [userId], provider, "user_id, provider");
	if (error) fail("Could not read your keys", error);
	const chosen = pickKey(rows, connection);
	if (!chosen) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	// The new one first: work asking in between finds one of the two, never none.
	for (const row of [chosen, ...rows.filter((r) => r !== chosen)]) {
		const parked = row !== chosen;
		if ((row.parked === true) === parked) continue;
		const set = await onlyKey(db.from(table).update({ parked, updated_at: new Date().toISOString() }), userId, provider, row);
		if (set.error) fail("Could not change which key is used", set.error);
	}
}

export async function renameKey(db: SupabaseClient, userId: string, provider: string, connection: string, raw: unknown): Promise<string> {
	const table = tableOrThrow(provider);
	const { rows, error } = await readKeyRows<Row>(db, table, [userId], provider, "user_id, provider");
	if (error) fail("Could not read your keys", error);
	const row = pickKey(rows, connection);
	if (!row) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	const name = nameFor(rows, raw, connection);
	const set = await onlyKey(db.from(table).update({ name, updated_at: new Date().toISOString() }), userId, provider, row);
	if (set.error) fail("Could not rename the key", set.error);
	return name;
}

/** Removes one key (null: the one in use). Its shares end with it, by a database trigger. False when it was not there. */
export async function removeKeyRow(db: SupabaseClient, table: KeyTable, userId: string, provider: string, connection: string | null): Promise<{ removed: boolean; error: DbError }> {
	const { rows, error } = await readKeyRows<Row>(db, table, [userId], provider, "user_id, provider");
	if (error) return { removed: false, error };
	const row = pickKey(rows, connection);
	if (!row) return { removed: false, error: null };
	const gone = await onlyKey(db.from(table).delete(), userId, provider, row);
	return { removed: !gone.error, error: gone.error };
}

function tableOrThrow(provider: string): KeyTable {
	const table = keyTableOf(provider);
	if (!table) throw new NamedKeyError("That key cannot be kept here.", 404);
	return table;
}

/** What a route was sent about which key to save, as SaveAs. */
export function readSaveAs(body: { connection?: unknown; name?: unknown; use?: unknown } | null | undefined): SaveAs {
	return {
		...(typeof body?.connection === "string" ? { connection: body.connection.slice(0, 40) } : {}),
		...(typeof body?.name === "string" ? { name: body.name.slice(0, 200) } : {}),
		...(typeof body?.use === "boolean" ? { use: body.use } : {}),
	};
}
