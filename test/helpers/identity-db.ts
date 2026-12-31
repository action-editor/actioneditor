/**
 * The file identity functions of supabase/schema.sql (source_file_ids and its
 * neighbours, and the split parts' join and spans: source_file_join_parts,
 * source_file_part_spans)
 * played by an in-memory model of the same rules, for tests of
 * lib/source/identity.ts and of the places that call it. Six tables can be
 * read as PostgREST reads them: the aliases, the transcript rows that hold
 * parts manifests, the file index a split upload's parts are proven against
 * (provider_file_index: My Files rows, and our listings of people's own
 * HighLevel locations), each account's own My Files folders (users), and
 * who may use which HighLevel location (ghl_connection_users,
 * ghl_connections, ghl_subaccount_users, ghl_locations). The storage ledger (storage_objects) can also be written,
 * as a move or a delete writes it.
 *
 * The model reads each function's parameter and column names from
 * supabase/schema.sql, so a call made with a name the SQL does not have, or an
 * answer read under another name, fails the test. The split parts' functions
 * were run in PGlite when written, against the same cases.
 */
import assert from "node:assert/strict";
import { SHARED_GHL_LOCATION_ID } from "./shared-location";
import { SCHEMA_SQL, SCHEMA_STATEMENTS, schemaColumn, schemaColumns, schemaFunction, schemaIndex } from "./schema-sql";
import type { canonicalOf } from "../../lib/source/identity";

type Db = Parameters<typeof canonicalOf>[0];
type Args = Record<string, unknown>;
type Signature = { params: string[]; required: string[]; columns: string[] | null };

/** A function's parameters (and which have no default) and the columns of a `RETURNS TABLE`. */
function signature(name: string): Signature {
	const sql = schemaFunction(name);
	const m = /^CREATE OR REPLACE FUNCTION "public"\."\w+"\(([^)]*)\) RETURNS (?:TABLE\(([^)]*)\)|\S+)/.exec(sql);
	assert.ok(m, `${name}'s signature reads`);
	assert.equal(sql.match(/^CREATE OR REPLACE FUNCTION /gm)?.length, 1, `${name} has one definition`);
	const first = (part: string) => /^"(\w+)" /.exec(part.trim())?.[1] ?? assert.fail(`${name}: ${part} names itself first`);
	const params = m[1]
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	return {
		params: params.map(first),
		required: params.filter((p) => !/ DEFAULT /.test(p)).map(first),
		columns: m[2] ? m[2].split(",").map(first) : null,
	};
}

/** The split parts' two functions. */
const PARTS_FUNCTIONS = ["source_file_join_parts", "source_file_part_spans"];
/** Every file identity function the schema has (source_file_…), the split parts' two aside. */
const IDENTITY_FUNCTIONS = SCHEMA_STATEMENTS.flatMap((s) => {
	const name = /^CREATE OR REPLACE FUNCTION "public"\."(source_file_\w+)"\(/.exec(s)?.[1];
	return name && !PARTS_FUNCTIONS.includes(name) ? [name] : [];
});

export const SIGNATURES = new Map(IDENTITY_FUNCTIONS.map((name) => [name, signature(name)]));
export const PARTS_SIGNATURES = new Map(PARTS_FUNCTIONS.map((name) => [name, signature(name)]));

/**
 * Every GRANT and REVOKE line of supabase/schema.sql that names the function
 * or table (the file states its privileges twice: where pg_dump puts them, and
 * again in its closing section).
 */
export function privilegeLines(kind: "FUNCTION" | "TABLE", name: string): string[] {
	const on = ` ON ${kind} "public"."${name}"${kind === "FUNCTION" ? "(" : " "}`;
	return SCHEMA_SQL.split("\n").filter((line) => /^(GRANT|REVOKE) /.test(line) && line.includes(on));
}

const ALIAS_COLUMNS = schemaColumns("source_file_aliases");
const INDEX_COLUMNS = schemaColumns("provider_file_index");
/** The transcript row's columns a manifest read names. */
const TRANSCRIPT_COLUMNS = ["id", "provider", "provider_file_id", "created_by", "parts_json"];
for (const c of TRANSCRIPT_COLUMNS) schemaColumn("external_media_transcripts", c);
const LOCATION_COLUMNS = schemaColumns("ghl_locations");
const MEMBER_COLUMNS = schemaColumns("ghl_connection_users");
const CONNECTION_COLUMNS = schemaColumns("ghl_connections");
const SIGN_IN_COLUMNS = schemaColumns("ghl_subaccount_users");
/** The users columns that name an account's own My Files folders. */
const USER_COLUMNS = (() => {
	assert.match(schemaColumn("users", "id"), /^"id" "uuid" /);
	assert.match(schemaColumn("users", "ghl_shared_folder_id"), /^"ghl_shared_folder_id" "text"$/);
	assert.match(schemaColumn("users", "ghl_shared_folder_copies"), /^"ghl_shared_folder_copies" "text"\[\]$/);
	return ["id", "ghl_shared_folder_id", "ghl_shared_folder_copies"];
})();
/**
 * The storage ledger's columns: where a file is and whose, its move
 * (moved_to_url, moved_at) and the move back's tries, the account store's
 * (store, ref, counted; a trigger derives them for ghl/supabase/box rows,
 * which this model does not run), and which file a copy was made from.
 */
const LEDGER_COLUMNS = (() => {
	// The model refuses a second row at a URL, deleted or not, because the index has no where clause.
	assert.match(schemaIndex("storage_objects_url_key"), /^CREATE UNIQUE INDEX "storage_objects_url_key" ON "public"\."storage_objects" USING "btree" \("url"\);$/);
	// What ledgerDefaults gives a new row.
	assert.equal(schemaColumn("storage_objects", "move_tries"), '"move_tries" integer DEFAULT 0 NOT NULL');
	const columns = schemaColumns("storage_objects");
	for (const c of ["moved_to_url", "moved_at", "move_tries", "move_tried_at", "store", "ref", "counted", "copied_from_url"]) {
		assert.ok(columns.includes(c), `storage_objects has ${c}`);
	}
	return columns;
})();
/** Tables lib/media/named-files.ts reads that hold nothing here. */
const NOBODYS_TABLES = ["source_vision_index", "source_segment_index", "media_files"];
/** The shared HighLevel location, whose My Files rows a walk of a person's own folder writes. */
export const SHARED_LOCATION = SHARED_GHL_LOCATION_ID;
/** The user_id of our own listing of a person's own location (lib/storage/provider-file-index.ts LOCATION_INDEX_USER). */
export const LOCATION_LISTING = "location";

/**
 * A manifest as source_file_join_parts reads it: each part's trimmed file id
 * ("" for none) and its start in whole milliseconds, floor(startSec * 1000 +
 * 0.5) as double precision gives it, or why it proves nothing.
 */
function readManifest(raw: unknown, first: string): string | Array<{ id: string; offset: number }> {
	// btrim with no characters given trims spaces only.
	const btrim = (s: string) => s.replace(/^ +| +$/g, "");
	const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).parts : undefined;
	if (!Array.isArray(list)) return "no-manifest";
	if (list.length < 2) return "single";
	if (list.length > 1000) return "bad";
	const out: Array<{ id: string; offset: number }> = [];
	for (const [i, entry] of list.entries()) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "bad";
		const { startSec, fileId } = entry as Record<string, unknown>;
		if (typeof startSec !== "number" || !Number.isFinite(startSec)) return "bad";
		if (startSec < 0 || startSec > 2147483.647) return "bad";
		const id = typeof fileId === "string" ? btrim(fileId) : "";
		const offset = Math.floor(startSec * 1000 + 0.5);
		if (i === 0) {
			if (id !== btrim(first)) return "not-own";
			if (offset !== 0) return "bad";
		} else if (offset <= out[i - 1].offset || (id !== "" && out.some((p) => p.id === id))) {
			return "bad";
		}
		out.push({ id, offset });
	}
	return out;
}

type AliasRow = {
	provider: string;
	provider_file_id: string;
	canonical_id: string;
	offset_ms: number;
	user_id: string | null;
	created_at: string;
};
type FileRow = {
	canonical_id: string;
	size_bytes: number | null;
	duration_ms: number | null;
	fingerprint: string | null;
	split_from: string | null;
	created_at: string;
};

class SqlError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

type Row = Record<string, unknown>;

/**
 * A PostgREST read over rows in memory: the filters and orders the callers
 * use, each column checked against the table's own. `fail` makes every read
 * of the table answer that error.
 */
function tableRead(table: string, all: () => Row[], columns: readonly string[], fail: () => string | null) {
	const filters: Array<(r: Row) => boolean> = [];
	const orders: Array<{ c: string; ascending: boolean }> = [];
	let limit = Number.POSITIVE_INFINITY;
	let from = 0;
	const column = (c: string) => assert.ok(columns.includes(c), `${table} has ${c}`);
	const builder = {
		select(list: string) {
			for (const c of list.split(",").map((x) => x.trim())) column(c);
			return builder;
		},
		eq(c: string, value: unknown) {
			column(c);
			filters.push((r) => r[c] === value);
			return builder;
		},
		neq(c: string, value: unknown) {
			column(c);
			// SQL's <>: a null is neither equal nor unequal.
			filters.push((r) => r[c] != null && r[c] !== value);
			return builder;
		},
		in(c: string, values: readonly unknown[]) {
			column(c);
			filters.push((r) => values.includes(r[c]));
			return builder;
		},
		or(expression: string) {
			const parts = expression.split(",").map((part) => {
				const [, c, value] = /^([a-z_]+)\.eq\.([^.()]+)$/.exec(part) ?? [];
				assert.ok(c, `or() is asked for eq parts only: ${part}`);
				column(c);
				return (r: Row) => r[c] === value;
			});
			filters.push((r) => parts.some((f) => f(r)));
			return builder;
		},
		gt(c: string, value: number | string) {
			column(c);
			filters.push((r) => (typeof value === "number" ? Number(r[c]) > value : String(r[c]) > value));
			return builder;
		},
		is(c: string, value: null) {
			column(c);
			assert.equal(value, null, "is() is asked for null only");
			filters.push((r) => r[c] == null);
			return builder;
		},
		not(c: string, op: string, value: null) {
			column(c);
			assert.deepEqual([op, value], ["is", null], "not() is asked for is null only");
			filters.push((r) => r[c] != null);
			return builder;
		},
		order(c: string, o: { ascending?: boolean } = {}) {
			column(c);
			orders.push({ c, ascending: o.ascending !== false });
			return builder;
		},
		limit(n: number) {
			limit = n;
			return builder;
		},
		range(a: number, b: number) {
			from = a;
			limit = b - a + 1;
			return builder;
		},
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
		then<T>(resolve: (v: { data: Row[] | null; error: { message: string } | null }) => T, reject?: (e: unknown) => T) {
			const failed = fail();
			if (failed) return Promise.resolve({ data: null, error: { message: failed } }).then(resolve, reject);
			const rows = all()
				.filter((r) => filters.every((f) => f(r)))
				.sort((a, b) => {
					for (const { c, ascending } of orders) {
						const [x, y] = [String(a[c]), String(b[c])];
						if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1);
					}
					return 0;
				})
				.slice(from, from + limit);
			return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve, reject);
		},
	};
	return builder;
}

/**
 * storage_objects as PostgREST reads and writes it, over `rows`: the filters
 * (not() and lt() among them, for the move back's cleanup) and orders callers
 * use (nulls placed as Postgres places them: after every
 * value ascending and before them descending, unless nullsFirst says
 * otherwise), update (its rows answered when .select() follows),
 * insert with the column defaults, upsert on url (the conflicting row takes the values
 * given, whoever's it is, unless ignoreDuplicates), maybeSingle, and the
 * unique index on url, which holds over every row, deleted or not, and
 * refuses the whole statement with 23505 as Postgres does. Every column named
 * is checked against the schema's. `fail` makes every call answer that
 * error.
 */
function ledgerTable(rows: Row[], mint: () => Row, fail: () => string | null) {
	const column = (c: string) => assert.ok(LEDGER_COLUMNS.includes(c), `storage_objects has ${c}`);
	const filters: Array<(r: Row) => boolean> = [];
	let op:
		| { kind: "select" }
		| { kind: "update"; values: Row }
		| { kind: "insert"; values: Row[] }
		| { kind: "upsert"; values: Row[]; ignoreDuplicates: boolean } = { kind: "select" };
	let returning = false;
	let single = false;
	let limit = Number.POSITIVE_INFINITY;
	const orders: Array<{ c: string; ascending: boolean; nullsFirst: boolean }> = [];
	const taken = (urls: unknown[]) => new Set(urls).size !== urls.length;
	const duplicate = { data: null, error: { code: "23505", message: 'duplicate key value violates unique constraint "storage_objects_url_key"' } };

	function run(): { data: unknown; error: { code?: string; message: string } | null } {
		const failed = fail();
		if (failed) return { data: null, error: { message: failed } };
		const matched = rows.filter((r) => filters.every((f) => f(r)));
		if (op.kind === "select") {
			const sorted = [...matched].sort((a, b) => {
				for (const { c, ascending, nullsFirst } of orders) {
					if (a[c] == null || b[c] == null) {
						if (a[c] == null && b[c] == null) continue;
						return (a[c] == null) === nullsFirst ? -1 : 1;
					}
					const [x, y] = [String(a[c]), String(b[c])];
					if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1);
				}
				return 0;
			});
			const out = sorted.slice(0, limit).map((r) => ({ ...r }));
			if (!single) return { data: out, error: null };
			if (out.length > 1) return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
			return { data: out[0] ?? null, error: null };
		}
		if (op.kind === "update") {
			const { values } = op;
			const after = matched.map((r) => ({ ...r, ...values }));
			const rest = rows.filter((r) => !matched.includes(r));
			if (taken([...rest, ...after].map((r) => r.url))) return duplicate;
			for (const [i, r] of matched.entries()) Object.assign(r, after[i]);
			return { data: returning ? after.map((r) => ({ ...r })) : null, error: null };
		}
		// An upsert's value whose url a row holds updates that row (ON CONFLICT (url) DO UPDATE SET each column given), or does nothing.
		const conflicts = op.kind === "upsert" ? op.values.map((v) => rows.find((r) => r.url === v.url)) : [];
		const updates = op.kind === "upsert" && !op.ignoreDuplicates ? op.values.flatMap((v, i) => (conflicts[i] ? [[conflicts[i], v] as const] : [])) : [];
		const made = op.values.filter((_, i) => !conflicts[i]).map((v) => ({ ...mint(), ...v }));
		for (const r of made) {
			if (r.user_id == null || r.provider == null || r.url == null) return { data: null, error: { code: "23502", message: "null value violates not-null constraint" } };
			if (!["ghl", "supabase", "box"].includes(String(r.provider))) return { data: null, error: { code: "23514", message: "storage_objects_provider_check" } };
		}
		if (taken([...rows, ...made].map((r) => r.url))) return duplicate;
		for (const [row, values] of updates) Object.assign(row, values);
		rows.push(...made);
		return { data: returning ? [...updates.map(([row]) => row), ...made].map((r) => ({ ...r })) : null, error: null };
	}

	const builder = {
		select(list?: string) {
			for (const c of (list ?? "").split(",").map((x) => x.trim()).filter(Boolean)) column(c);
			if (op.kind !== "select") returning = true;
			return builder;
		},
		eq(c: string, value: unknown) {
			column(c);
			filters.push((r) => r[c] === value);
			return builder;
		},
		in(c: string, values: readonly unknown[]) {
			column(c);
			filters.push((r) => values.includes(r[c]));
			return builder;
		},
		is(c: string, value: null) {
			column(c);
			assert.equal(value, null, "is() is asked for null only");
			filters.push((r) => r[c] == null);
			return builder;
		},
		not(c: string, op: string, value: null) {
			column(c);
			assert.deepEqual([op, value], ["is", null], "not() is asked for is null only");
			filters.push((r) => r[c] != null);
			return builder;
		},
		lt(c: string, value: string) {
			column(c);
			// SQL's <: a null is not less than anything. Times are ISO strings, which sort as the times do.
			filters.push((r) => r[c] != null && String(r[c]) < value);
			return builder;
		},
		limit(n: number) {
			limit = n;
			return builder;
		},
		order(c: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) {
			column(c);
			const ascending = o.ascending !== false;
			orders.push({ c, ascending, nullsFirst: o.nullsFirst ?? !ascending });
			return builder;
		},
		maybeSingle() {
			single = true;
			return builder;
		},
		update(values: Row) {
			for (const c of Object.keys(values)) column(c);
			op = { kind: "update", values };
			return builder;
		},
		insert(values: Row | Row[]) {
			const list = Array.isArray(values) ? values : [values];
			for (const v of list) for (const c of Object.keys(v)) column(c);
			op = { kind: "insert", values: list };
			return builder;
		},
		upsert(values: Row | Row[], o: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
			assert.equal(o.onConflict, "url", "the ledger's only unique key is url");
			const list = Array.isArray(values) ? values : [values];
			for (const v of list) for (const c of Object.keys(v)) column(c);
			op = { kind: "upsert", values: list, ignoreDuplicates: o.ignoreDuplicates === true };
			return builder;
		},
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
		then<T>(resolve: (v: ReturnType<typeof run>) => T, reject?: (e: unknown) => T) {
			return Promise.resolve(run()).then(resolve, reject);
		},
	};
	return builder;
}

/**
 * The identity functions over two maps, by the rules supabase/schema.sql states.
 * `derived` holds the addresses (provider + "\0" + file id) something was made
 * from. `manifests` holds the parts manifests (parts_json) on transcript rows,
 * by address; `manifest()` adds one, which also marks its address derived (a
 * transcript row is), with the account that claimed the row. `hold()` puts a
 * file in an account's own My Files index (provider_file_index, as a walk of
 * their folder writes it: under the folder that listed it, by default their
 * own root folder, which users records); `folder()` adds a folder row there
 * and `myFolders()` sets which folders users records as theirs. `connect()` makes an account a member of the
 * connection that holds a HighLevel location (ghl_connection_users,
 * ghl_connections, ghl_locations), and notes that it was signed in there
 * (ghl_subaccount_users); `listLocation()` puts files in our own listing of a
 * location (provider_file_index under LOCATION_LISTING, as a folder listing
 * with the location's token writes it). `failures` makes the next call of a
 * function fail with a code; `failTables` makes every read of a table fail.
 */
export function identityDb(opts: { derived?: string[]; failures?: Array<{ fn: string; code: string }>; failTables?: string[] } = {}) {
	const files = new Map<string, FileRow>();
	const aliases = new Map<string, AliasRow>();
	const derived = new Set(opts.derived ?? []);
	const manifests = new Map<string, unknown>();
	const authors = new Map<string, string | null>();
	const index: Row[] = [];
	const locations: Row[] = [];
	const members: Row[] = [];
	const connections: Row[] = [];
	const signIns: Row[] = [];
	const users: Row[] = [];
	const ledger: Row[] = [];
	const tableReads: string[] = [];
	const failures = [...(opts.failures ?? [])];
	const calls: Array<{ fn: string; args: Args }> = [];
	let seq = 0;
	let clock = 0;
	const now = () => new Date(Date.UTC(2026, 10, 16, 0, 0, clock++)).toISOString();
	const newId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
	const key = (provider: string, fileId: string) => `${provider}\u0000${fileId}`;
	const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
	const owner = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
	const count = (id: string) => [...aliases.values()].filter((a) => a.canonical_id === id).length;
	const hasDerived = (id: string) =>
		[...aliases.values()].some((a) => a.canonical_id === id && derived.has(key(a.provider, a.provider_file_id)));
	const newFile = (id: string, splitFrom: string | null = null): FileRow => ({
		canonical_id: id,
		size_bytes: null,
		duration_ms: null,
		fingerprint: null,
		split_from: splitFrom,
		created_at: now(),
	});

	async function fileIds(providers: string[], fileIdList: string[], create: boolean) {
		if (providers.length !== fileIdList.length) throw new SqlError("22023", "p_providers and p_file_ids differ in length");
		const wanted = new Map<string, [string, string]>();
		providers.forEach((p, i) => {
			wanted.set(key(p, fileIdList[i]), [p, fileIdList[i]]);
		});
		if (create) {
			const missing = [...wanted.entries()]
				.filter(([k, [p, f]]) => p && f && !aliases.has(k))
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			// Another caller may run between the check and the insert, as in Postgres.
			await tick();
			const minted = missing.map(() => newId());
			for (const id of minted) files.set(id, newFile(id));
			const kept = new Set<string>();
			missing.forEach(([k, [p, f]], i) => {
				if (aliases.has(k)) return; // on conflict do nothing
				aliases.set(k, { provider: p, provider_file_id: f, canonical_id: minted[i], offset_ms: 0, user_id: null, created_at: now() });
				kept.add(minted[i]);
			});
			for (const id of minted) if (!kept.has(id)) files.delete(id);
		}
		return [...wanted.keys()].flatMap((k) => {
			const a = aliases.get(k);
			return a ? [{ provider: a.provider, provider_file_id: a.provider_file_id, canonical_id: a.canonical_id, offset_ms: a.offset_ms }] : [];
		});
	}

	function matches(size: number, fingerprint: string, user: string): string[] {
		return [...files.values()]
			.filter(
				(f) =>
					f.fingerprint === fingerprint &&
					f.size_bytes === size &&
					!f.split_from &&
					[...aliases.values()].some((a) => a.canonical_id === f.canonical_id && a.user_id === user),
			)
			.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
			.map((f) => f.canonical_id);
	}

	const impl: Record<string, (a: Args) => Promise<unknown>> = {
		source_file_ids: async (a) => fileIds(a.p_providers as string[], a.p_file_ids as string[], a.p_create !== false),
		source_file_add_alias: async (a) => {
			const [fp, ff, p, f] = [a.p_from_provider, a.p_from_file_id, a.p_provider, a.p_file_id].map((v) => String(v ?? ""));
			const offset = Number(a.p_offset_ms ?? 0);
			const user = owner(a.p_user_id);
			if (!fp || !ff || !p || !f) throw new SqlError("22023", "both addresses need a provider and a file id");
			if (fp === p && ff === f) throw new SqlError("22023", "an address is not an alias of itself");
			if (offset < 0) throw new SqlError("22023", "the offset cannot be negative");
			await fileIds([fp], [ff], true);
			const target = aliases.get(key(fp, ff))?.canonical_id as string;
			const k = key(p, f);
			const row = (outcome: string, reason: string | null, other: string | null) => [
				{ outcome, reason, canonical_id: target, other_canonical_id: other },
			];
			if (!aliases.has(k)) {
				if (!derived.has(k)) {
					aliases.set(k, { provider: p, provider_file_id: f, canonical_id: target, offset_ms: offset, user_id: user, created_at: now() });
					return row("joined", null, null);
				}
				await fileIds([p], [f], true);
			}
			const mine = aliases.get(k) as AliasRow;
			const other = mine.canonical_id;
			if (other === target) {
				if (mine.offset_ms !== offset) return row("offset-differs", null, null);
				if (user && !mine.user_id) mine.user_id = user;
				return row("already", null, null);
			}
			if ([...aliases.entries()].some(([k2, x]) => x.canonical_id === other && k2 !== k)) return row("conflict", "shared", other);
			if (files.get(other)?.split_from) return row("conflict", "split", other);
			if (hasDerived(other)) return row("conflict", "derived", other);
			mine.canonical_id = target;
			mine.offset_ms = offset;
			mine.user_id = mine.user_id ?? user;
			files.delete(other);
			return row("joined", null, other);
		},
		source_file_unmerge: async (a) => {
			const mine = aliases.get(key(String(a.p_provider), String(a.p_file_id)));
			if (!mine) return [{ outcome: "unknown", canonical_id: null, previous_id: null, aliases_left: null }];
			const previous = mine.canonical_id;
			const id = newId();
			files.set(id, newFile(id, previous));
			mine.canonical_id = id;
			mine.offset_ms = 0;
			return [{ outcome: "split", canonical_id: id, previous_id: previous, aliases_left: count(previous) }];
		},
		source_file_remove_alias: async (a) => {
			const k = key(String(a.p_provider), String(a.p_file_id));
			const mine = aliases.get(k);
			if (!mine) return [];
			aliases.delete(k);
			return [{ canonical_id: mine.canonical_id, aliases_left: count(mine.canonical_id) }];
		},
		source_file_fingerprint_matches: async (a) =>
			matches(Number(a.p_size_bytes), String(a.p_fingerprint), String(a.p_user_id ?? "")),
		source_file_set_fingerprint: async (a) => {
			const [p, f] = [String(a.p_provider ?? ""), String(a.p_file_id ?? "")];
			const size = Number(a.p_size_bytes);
			const fingerprint = String(a.p_fingerprint ?? "");
			const duration = a.p_duration_ms == null ? null : Number(a.p_duration_ms);
			if (!p || !f) throw new SqlError("22023", "the address needs a provider and a file id");
			if (!(size > 0)) throw new SqlError("22023", "the size must be above 0");
			if (!/^[0-9a-f]{32}$/.test(fingerprint)) throw new SqlError("22023", "not a sampled fingerprint");
			await fileIds([p], [f], true);
			const mine = aliases.get(key(p, f)) as AliasRow;
			if (!mine.user_id) mine.user_id = owner(a.p_user_id);
			if (mine.offset_ms > 0) return [{ outcome: "part", canonical_id: mine.canonical_id }];
			const file = files.get(mine.canonical_id) as FileRow;
			if ((file.size_bytes != null && file.size_bytes !== size) || (file.fingerprint != null && file.fingerprint !== fingerprint)) {
				return [{ outcome: "conflict", canonical_id: file.canonical_id }];
			}
			let outcome = "unchanged";
			if (file.fingerprint == null || (file.duration_ms == null && duration != null)) {
				file.size_bytes = size;
				file.fingerprint = fingerprint;
				file.duration_ms = file.duration_ms ?? duration;
				outcome = "set";
			}
			if (a.p_merge === true && mine.user_id && !file.split_from && count(file.canonical_id) === 1 && !hasDerived(file.canonical_id)) {
				const others = matches(size, fingerprint, mine.user_id).filter((id) => id !== file.canonical_id);
				if (others.length === 1) {
					mine.canonical_id = others[0];
					mine.offset_ms = 0;
					files.delete(file.canonical_id);
					return [{ outcome: "merged", canonical_id: others[0] }];
				}
			}
			return [{ outcome, canonical_id: file.canonical_id }];
		},
		source_file_join_parts: async (a) => {
			const [p, f] = [String(a.p_provider ?? ""), String(a.p_file_id ?? "")];
			if (!p || !f) throw new SqlError("22023", "the address needs a provider and a file id");
			const refused = (reason: string, target: string | null = null) => [
				{ part: null, provider_file_id: f, offset_ms: null, outcome: "refused", reason, canonical_id: target, other_canonical_id: null },
			];
			const plan = readManifest(manifests.get(key(p, f)), f);
			if (typeof plan === "string") return refused(plan);
			await fileIds([p], [f], true);
			const first = aliases.get(key(p, f)) as AliasRow;
			const target = first.canonical_id;
			if (first.offset_ms !== 0) return refused("part", target);
			const out: Args[] = [];
			for (const [i, { id, offset }] of plan.entries()) {
				if (i === 0) continue;
				const row = (outcome: string, reason: string | null, other: string | null) =>
					out.push({ part: i + 1, provider_file_id: id || null, offset_ms: offset, outcome, reason, canonical_id: target, other_canonical_id: other });
				if (!id) {
					row("skipped", "no-id", null);
					continue;
				}
				const k = key(p, id);
				// parts_json is not null: a JSON null is written as SQL null.
				const lists = manifests.get(k) != null;
				const mine = aliases.get(k);
				if (!mine) {
					if (lists) row("conflict", "manifest", null);
					else {
						aliases.set(k, { provider: p, provider_file_id: id, canonical_id: target, offset_ms: offset, user_id: null, created_at: now() });
						row("joined", null, null);
					}
					continue;
				}
				const other = mine.canonical_id;
				if (other === target) {
					row(mine.offset_ms === offset ? "already" : "offset-differs", null, null);
					continue;
				}
				if (lists) row("conflict", "manifest", other);
				else if ([...aliases.entries()].some(([k2, x]) => x.canonical_id === other && k2 !== k)) row("conflict", "shared", other);
				else if (files.get(other)?.split_from) row("conflict", "split", other);
				else if (first.user_id && mine.user_id && mine.user_id !== first.user_id) row("conflict", "owner", other);
				else {
					mine.canonical_id = target;
					mine.offset_ms = offset;
					if (derived.has(k)) row("joined", "kept", other);
					else {
						files.delete(other);
						row("joined", null, other);
					}
				}
			}
			return out;
		},
		source_file_part_spans: async (a) => {
			const providers = a.p_providers as string[] | null | undefined;
			const fileIdList = a.p_file_ids as string[] | null | undefined;
			if (providers == null || fileIdList == null) return [];
			if (providers.length !== fileIdList.length) throw new SqlError("22023", "p_providers and p_file_ids differ in length");
			const wanted = new Set(providers.map((p, i) => key(p, fileIdList[i])));
			return [...wanted].flatMap((k) => {
				const mine = aliases.get(k);
				// An inner join on source_files.
				if (!mine || !files.has(mine.canonical_id)) return [];
				const later = [...aliases.values()]
					.filter((b) => b.canonical_id === mine.canonical_id && b.offset_ms > mine.offset_ms)
					.map((b) => b.offset_ms);
				return [
					{
						provider: mine.provider,
						provider_file_id: mine.provider_file_id,
						canonical_id: mine.canonical_id,
						offset_ms: mine.offset_ms,
						next_offset_ms: later.length ? Math.min(...later) : null,
						file_end_ms: files.get(mine.canonical_id)?.duration_ms ?? null,
					},
				];
			});
		},
	};

	async function rpc(fn: string, args: Args) {
		calls.push({ fn, args });
		const sig = SIGNATURES.get(fn) ?? PARTS_SIGNATURES.get(fn);
		assert.ok(sig, `${fn} is defined in schema.sql`);
		for (const name of Object.keys(args)) assert.ok(sig.params.includes(name), `${fn} has a parameter ${name}`);
		for (const name of sig.required) assert.ok(name in args, `${fn} is given ${name}`);
		const at = failures.findIndex((x) => x.fn === fn);
		if (at >= 0) {
			const [failure] = failures.splice(at, 1);
			return { data: null, error: { code: failure.code, message: `injected ${failure.code}` } };
		}
		const run = impl[fn];
		assert.ok(run, `the model plays ${fn}`);
		try {
			const data = await run(args);
			if (sig.columns && Array.isArray(data)) {
				for (const row of data) {
					assert.deepEqual(Object.keys(row as object).sort(), [...sig.columns].sort(), `${fn} answers with the schema's columns`);
				}
			}
			return { data, error: null };
		} catch (e) {
			if (e instanceof SqlError) return { data: null, error: { code: e.code, message: e.message } };
			throw e;
		}
	}

	const failing = new Set(opts.failTables ?? []);
	const failure = (table: string) => () => (failing.has(table) ? `injected: ${table} is down` : null);
	const transcriptRows = (): Row[] =>
		[...manifests].map(([k, parts_json], i) => {
			const [provider, provider_file_id] = k.split("\u0000");
			return { id: String(i + 1).padStart(8, "0"), provider, provider_file_id, created_by: authors.get(k) ?? null, parts_json };
		});

	function from(table: string) {
		tableReads.push(table);
		if (table === "source_file_aliases") return tableRead(table, () => [...aliases.values()], ALIAS_COLUMNS, failure(table));
		if (table === "provider_file_index") return tableRead(table, () => index, INDEX_COLUMNS, failure(table));
		if (table === "external_media_transcripts") return tableRead(table, transcriptRows, TRANSCRIPT_COLUMNS, failure(table));
		if (table === "ghl_locations") return tableRead(table, () => locations, LOCATION_COLUMNS, failure(table));
		if (table === "ghl_connection_users") return tableRead(table, () => members, MEMBER_COLUMNS, failure(table));
		if (table === "ghl_connections") return tableRead(table, () => connections, CONNECTION_COLUMNS, failure(table));
		if (table === "ghl_subaccount_users") return tableRead(table, () => signIns, SIGN_IN_COLUMNS, failure(table));
		if (table === "users") return tableRead(table, () => users, USER_COLUMNS, failure(table));
		if (table === "storage_objects") return ledgerTable(ledger, ledgerDefaults, failure(table));
		// Whose a file is, asked of the search indexes and the shared files' catalogue too: the model has none.
		if (NOBODYS_TABLES.includes(table)) return tableRead(table, () => [], schemaColumns(table), failure(table));
		assert.fail(`the model holds no table ${table}`);
	}

	/** A storage_objects row as an insert leaves it before its values: every column null but the defaults. */
	function ledgerDefaults(): Row {
		return { ...Object.fromEntries(LEDGER_COLUMNS.map((c) => [c, null])), id: newId(), created_at: now(), move_tries: 0 };
	}

	/** `userId`'s users row, made on first use with a root folder of its own ("root-of-{id}") and no copies. */
	function userRow(userId: string): Row {
		let row = users.find((u) => u.id === userId);
		if (!row) {
			row = { id: userId, ghl_shared_folder_id: `root-of-${userId}`, ghl_shared_folder_copies: null };
			users.push(row);
		}
		return row;
	}

	/** A live (or gone) row of `userId`'s My Files index. */
	function myFilesRow(userId: string, fileId: string, type: "file" | "folder", parent: string | null, o: { gone?: boolean; provider?: string; location?: string }) {
		index.push({
			user_id: userId,
			provider: o.provider ?? "SharedStorage",
			location_id: o.location ?? SHARED_LOCATION,
			file_id: fileId,
			type,
			name: type === "file" ? `${fileId}.mp4` : fileId,
			parent_id: parent,
			seen_at: now(),
			gone_at: o.gone ? now() : null,
		});
	}

	/** The connection that holds a location, its own or that of `agency`: one ghl_locations row per location id, as its unique index keeps it. */
	function locationRow(locationId: string, o: { active?: boolean; token?: string; agency?: string } = {}): Row {
		let row = locations.find((r) => r.location_id === locationId);
		if (!row) {
			const company = o.agency ?? `loc:${locationId}`;
			if (!connections.some((c) => c.company_id === company)) {
				connections.push({ id: `connection-of-${company}`, company_id: company, user_id: null, user_type: o.agency ? "Company" : "Location", access_token: "token" });
			}
			row = {
				id: `location-row-${locations.length + 1}`,
				connection_id: `connection-of-${company}`,
				user_id: null,
				location_id: locationId,
				location_name: null,
				access_token: o.token ?? `token-${locationId}`,
				refresh_token: o.token ?? `refresh-${locationId}`,
				token_expires_at: "2026-11-18T00:00:00.000Z",
				is_active: o.active !== false,
				created_at: now(),
				updated_at: now(),
			};
			locations.push(row);
		}
		return row;
	}

	return {
		db: { rpc, from } as unknown as Db,
		files,
		aliases,
		derived,
		manifests,
		index,
		locations,
		members,
		users,
		/** storage_objects' rows, as the model's reads and writes leave them. */
		ledger,
		calls,
		/** Every table read, in order. */
		tableReads,
		/** A storage_objects row as the table would hold it: the column defaults, then `values`. Returns it. */
		ledgerRow: (values: Row): Row => {
			for (const c of Object.keys(values)) assert.ok(LEDGER_COLUMNS.includes(c), `storage_objects has ${c}`);
			const row = { ...ledgerDefaults(), ...values };
			assert.ok(!ledger.some((r) => r.url === row.url), `one row at ${String(row.url)}: the url is unique`);
			ledger.push(row);
			return row;
		},
		mark: (provider: string, fileId: string) => derived.add(key(provider, fileId)),
		/**
		 * A transcript row at the address holding `partsJson` as its parts
		 * manifest (also marks the address derived), claimed by `author`.
		 */
		manifest: (provider: string, fileId: string, partsJson: unknown, author: string | null = null) => {
			manifests.set(key(provider, fileId), partsJson);
			authors.set(key(provider, fileId), author);
			derived.add(key(provider, fileId));
		},
		/**
		 * `fileIds` listed in `userId`'s own My Files index, as a walk of their
		 * folder writes them: under `parent`, by default their own root folder
		 * (users.ghl_shared_folder_id, made on first use); null writes a row with
		 * no folder, as rows were before listings kept it. `gone` marks them
		 * gone, `provider`/`location`/`type` write other rows the proof must not take.
		 */
		hold: (
			userId: string,
			fileIds: string[],
			o: { gone?: boolean; provider?: string; location?: string; type?: "file" | "folder"; parent?: string | null } = {},
		) => {
			const parent = o.parent === undefined ? (userRow(userId).ghl_shared_folder_id as string) : o.parent;
			for (const fileId of fileIds) myFilesRow(userId, fileId, o.type ?? "file", parent, o);
		},
		/** A folder row of `userId`'s My Files index under `parent` (null: none). */
		folder: (userId: string, folderId: string, parent: string | null, o: { gone?: boolean; provider?: string; location?: string } = {}) => {
			myFilesRow(userId, folderId, "folder", parent, o);
		},
		/**
		 * The folders users records as `userId`'s own: `root` (null: none) and
		 * HighLevel's copies of it (null: never picked). Returns the root.
		 */
		myFolders: (userId: string, o: { root?: string | null; copies?: string[] | null } = {}): string | null => {
			const row = userRow(userId);
			if (o.root !== undefined) row.ghl_shared_folder_id = o.root;
			if (o.copies !== undefined) row.ghl_shared_folder_copies = o.copies;
			return row.ghl_shared_folder_id as string | null;
		},
		/**
		 * `userId` was signed in at `locationId`, and so is a member of the
		 * connection that holds it (made on first use: active, with a real
		 * token, and the location's own unless `agency` names one that holds
		 * others too). Returns the location's row id, whose token asks HighLevel
		 * about it.
		 */
		connect: (userId: string, locationId: string, o: { active?: boolean; token?: string; agency?: string } = {}): string => {
			const row = locationRow(locationId, o);
			const connection = row.connection_id as string;
			if (!members.some((m) => m.connection_id === connection && m.user_id === userId)) {
				members.push({ id: `member-${members.length + 1}`, connection_id: connection, user_id: userId, created_at: now() });
			}
			signIns.push({ id: `sign-in-${signIns.length + 1}`, company_id: "", location_id: locationId, user_id: userId, hl_user_id: "", created_at: now() });
			return row.id as string;
		},
		/** `fileIds` in our own listing of `locationId`, as a folder listing made with its token writes them. */
		listLocation: (locationId: string, fileIds: string[], o: { gone?: boolean; type?: "file" | "folder"; parent?: string } = {}) => {
			for (const fileId of fileIds) {
				index.push({
					user_id: LOCATION_LISTING,
					provider: "HighLevel",
					location_id: locationId,
					file_id: fileId,
					type: o.type ?? "file",
					name: `${fileId}.mp4`,
					parent_id: o.parent ?? "__root__",
					seen_at: now(),
					gone_at: o.gone ? now() : null,
				});
			}
		},
	};
}
