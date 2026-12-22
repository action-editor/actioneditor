/**
 * scripts/source-store-orphans.ts — records in the source store that no file
 * names any more. Bounded,
 * resumable and read-mostly: it lists the file keys the store's namespaces
 * hold, maps each back to a canonical id by hashing every source_files id,
 * and reports the keys that name no canonical id and those whose file no
 * address names. Only --go removes anything, and it checks each key again
 * first. No cron runs it.
 *
 * Where such records come from:
 *   - A join or a merge deletes the other file's source_files row
 *     (source_file_add_alias "joined", source_file_set_fingerprint "merged",
 *     source_file_join_parts): records written under that id name no
 *     canonical id. The plan's C7 note asks for their removal.
 *   - An unmerge leaves records under the old id when no address is left on
 *     it; forgetAddressRecords (lib/source/store/write.ts) removes the alias
 *     before the records, so a failed removal leaves them behind; and a
 *     removal by filter can miss a row that a write put in while it ran:
 *     delete_by_filter evaluates "their filter against a namespace snapshot",
 *     so "newly qualifying documents that were inserted or updated between
 *     the two phases will be missed" (https://turbopuffer.com/docs/guarantees,
 *     read 2026-11-16). Those files have a canonical id and no alias.
 *
 * How the keys are listed (https://turbopuffer.com/docs/query, read
 * 2026-11-16). `aggregate_by` {"n": ["Count"]} with `group_by` ["file"]
 * answers `aggregation_groups`, "Sorted by group key. No more than
 * limit.total groups returned" (limit.total at most 10,000). The store
 * refuses `limit` on an aggregate (422 on the Dev organization, 2026-11-16:
 * "unknown field `limit`, expected one of `aggregate_by`, `filters`,
 * `group_by`, `top_k`, `offset`"), so the page size goes as `top_k`, which
 * the docs give as an "Alias for limit.total". `offset` is "Not supported for
 * aggregation queries", so a page goes on from its last key with a filter,
 * file > key. "Aggregations are still being optimized - we do not
 * recommend using them for latency sensitive workloads on namespaces that
 * exceed 1M documents in size": this is no such workload, but a call that
 * fails or runs past STORE_TIMEOUT_MS falls back to listing ids, which the
 * docs page by id: "to paginate by id, advance a greater-than filter on id".
 * Every record id starts with its file's key and ':', so one query a file,
 * rank_by ["id", "asc"] with limit 1 and id > `${key};` (';' is the character
 * after ':'), skips the rest of the file's rows. Both listings run in key
 * order, so a run ends at a key and the next starts after it (--after).
 *
 * Reads are strong, the query's default ("Searches all unindexed writes";
 * https://turbopuffer.com/docs/query), so a key written just before the run
 * is listed and checked like any other.
 *
 * Runs only against a Dev turbopuffer organization
 * (scripts/store-baselines/org-guard.ts). The database is the env file's: the
 * run reads source_files and source_file_aliases, and writes nothing there.
 *
 *   pnpm exec tsx scripts/source-store-orphans.ts --env <file> --accounts
 *   pnpm exec tsx scripts/source-store-orphans.ts --env <file> --user <id>
 *     [--list | --go] [--after <key>] [--limit <n>] [--by aggregate|ids]
 *     [--namespaces <a,b>] [--max-share <0..1>]
 *
 * Records are kept by account (lib/source/store/account.ts): a run goes
 * through one account's namespaces, --user's; --accounts lists the accounts
 * that hold records.
 *
 * test/source-store-orphans.test.ts covers it with a stand-in store.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { canonicalFileKey } from "../lib/source/store/records/ids";
import { CARD_NAMESPACE, TEXT_NAMESPACE } from "../lib/source/store/records/namespaces";
import { type StoreFetch, storeRequest } from "../lib/source/store/turbopuffer";
import { holdingAccounts, useAccountOf } from "./store-account";
import { assertDevOrganization } from "./store-baselines/org-guard";

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

/** The namespaces whose rows carry a file key: the records and the cards' meanings. */
export const ORPHAN_NAMESPACES: readonly string[] = Object.freeze([TEXT_NAMESPACE, CARD_NAMESPACE]);
/** Keys a namespace lists in one run, unless asked otherwise. */
export const ORPHAN_LIMIT = 500;
/** limit.total's maximum. */
export const ORPHAN_LIMIT_MAX = 10_000;
/** --go refuses when more of the keys than this are orphans: a store and a database of two setups look like that. */
export const ORPHAN_SHARE_MAX = 0.5;
/** Below this many keys the share says nothing. */
const SHARE_MIN_KEYS = 20;
/** source_files rows a read. */
const FILE_PAGE = 1000;
/** Canonical ids in one aliases read. */
const ALIAS_BATCH = 100;
/** A file row made this long before the run began still counts as made during it (this machine's clock against the database's). */
const SKEW_MS = 10 * 60_000;
/** Rows made during a run that one read takes; more and no key without a canonical id is removed. */
const MADE_MAX = 10_000;

export type OrphanReason = "no canonical id" | "no alias";

export interface Orphan {
	key: string;
	reason: OrphanReason;
	/** The file the key is the hash of, when source_files holds it. */
	canonicalId: string | null;
	/** Rows each namespace holds under the key: counted by an aggregate, null when ids were listed, 0 when the namespace listed none. */
	rows: Record<string, number | null>;
	/** --go: rows removed in each namespace (null where the store did not say). */
	removed?: Record<string, number | null>;
	/** --go: why the key was left as it is. */
	left?: string;
	/** --go: an address that named the file once its records were removed. */
	after?: string;
}

export interface Listing {
	by: "aggregate" | "ids";
	/** Keys listed. */
	keys: number;
	/** The page held `limit` keys: the namespace goes on past its last one. */
	full: boolean;
	/** Why ids were listed instead of an aggregate. */
	why?: string;
}

export interface OrphanReport {
	/** Keys looked at: after `after` and up to `next`. */
	keys: number;
	/** source_files rows hashed. */
	files: number;
	orphans: Orphan[];
	listed: Record<string, Listing>;
	/** --go: keys whose records were removed. */
	removed: number;
	/** Go on with --after this key; null once every namespace was listed to its end. */
	next: string | null;
	/** --go removed nothing, and why. */
	refused?: string;
	errors: string[];
}

export interface OrphanOptions {
	db: SupabaseClient;
	env?: Env;
	fetch?: StoreFetch;
	namespaces?: readonly string[];
	/** Start after this key (the last run's `next`). */
	after?: string | null;
	/** Keys a namespace lists (ORPHAN_LIMIT; at most ORPHAN_LIMIT_MAX). */
	limit?: number;
	/** Remove what is found. Off, nothing is written anywhere. */
	go?: boolean;
	/** "ids" lists ids without trying an aggregate first. */
	by?: "aggregate" | "ids";
	maxShare?: number;
	now?: () => number;
}

const isMissing = (e: unknown) => e instanceof Error && / 404: /.test(e.message);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Keys after `after`, in order, with their row counts, from an aggregate. */
async function keysByAggregate(namespace: string, after: string | null, limit: number, io: { env?: Env; fetch?: StoreFetch }): Promise<Map<string, number | null>> {
	const body: Row = { aggregate_by: { n: ["Count"] }, group_by: ["file"], top_k: limit };
	if (after) body.filters = ["file", "Gt", after];
	const { json } = await storeRequest(namespace, "/query", body, { ...io, failFast: false });
	const groups = json.aggregation_groups;
	if (!Array.isArray(groups)) throw new Error("the answer holds no aggregation_groups");
	const out = new Map<string, number | null>();
	for (const g of groups as Row[]) {
		// A row with no file is listed by no key; records always carry one.
		if (typeof g?.file !== "string" || !g.file) continue;
		const n = Number(g.n);
		out.set(g.file, Number.isFinite(n) ? n : null);
	}
	return out;
}

/** Keys after `after`, in order, one query each: the first id past the last key's rows. */
async function keysByIds(namespace: string, after: string | null, limit: number, io: { env?: Env; fetch?: StoreFetch }): Promise<Map<string, number | null>> {
	const out = new Map<string, number | null>();
	let from = after;
	while (out.size < limit) {
		const body: Row = { rank_by: ["id", "asc"], limit: 1, include_attributes: ["file"] };
		if (from) body.filters = ["id", "Gt", `${from};`];
		const { json } = await storeRequest(namespace, "/query", body, { ...io, failFast: false });
		const row = (json.rows as Row[] | undefined)?.[0];
		if (!row) break;
		const id = String(row.id);
		const cut = id.indexOf(":");
		const prefix = cut > 0 ? id.slice(0, cut) : id;
		out.set(typeof row.file === "string" && row.file ? row.file : prefix, null);
		from = prefix;
	}
	return out;
}

async function listNamespace(
	namespace: string,
	opts: { after: string | null; limit: number; by: "aggregate" | "ids"; io: { env?: Env; fetch?: StoreFetch } },
): Promise<{ keys: Map<string, number | null>; listing: Listing }> {
	const done = (keys: Map<string, number | null>, by: Listing["by"], why?: string) => ({
		keys,
		listing: { by, keys: keys.size, full: keys.size >= opts.limit, ...(why ? { why } : {}) },
	});
	let why: string | undefined;
	if (opts.by === "aggregate") {
		try {
			return done(await keysByAggregate(namespace, opts.after, opts.limit, opts.io), "aggregate");
		} catch (e) {
			if (isMissing(e)) return done(new Map(), "aggregate");
			why = `the aggregate failed: ${message(e)}`;
		}
	}
	try {
		return done(await keysByIds(namespace, opts.after, opts.limit, opts.io), "ids", why);
	} catch (e) {
		if (isMissing(e)) return done(new Map(), "ids", why);
		throw e;
	}
}

/** Every canonical id by its file key: source_files read in id order, a page at a time. */
async function canonicalKeys(db: SupabaseClient): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	let after: string | null = null;
	for (;;) {
		let q = db.from("source_files").select("canonical_id");
		if (after) q = q.gt("canonical_id", after);
		const { data, error } = await q.order("canonical_id", { ascending: true }).limit(FILE_PAGE);
		if (error) throw new Error(`source_files: ${error.message}`);
		const ids = ((data ?? []) as Row[]).map((r) => String(r.canonical_id));
		for (const id of ids) out.set(await canonicalFileKey(id), id);
		if (ids.length < FILE_PAGE) return out;
		after = ids[ids.length - 1];
	}
}

/** The canonical ids among `ids` that an address names. */
async function aliased(db: SupabaseClient, ids: readonly string[]): Promise<Set<string>> {
	const out = new Set<string>();
	for (let i = 0; i < ids.length; i += ALIAS_BATCH) {
		const { data, error } = await db
			.from("source_file_aliases")
			.select("canonical_id")
			.in("canonical_id", ids.slice(i, i + ALIAS_BATCH));
		if (error) throw new Error(`source_file_aliases: ${error.message}`);
		for (const r of (data ?? []) as Row[]) out.add(String(r.canonical_id));
	}
	return out;
}

/** The keys of the file rows made since `sinceMs`; null when there are too many to read in one go. */
async function keysMadeSince(db: SupabaseClient, sinceMs: number): Promise<Set<string> | null> {
	const { data, error } = await db
		.from("source_files")
		.select("canonical_id")
		.gte("created_at", new Date(sinceMs).toISOString())
		.limit(MADE_MAX);
	if (error) throw new Error(`source_files: ${error.message}`);
	const rows = (data ?? []) as Row[];
	if (rows.length >= MADE_MAX) return null;
	const out = new Set<string>();
	for (const r of rows) out.add(await canonicalFileKey(String(r.canonical_id)));
	return out;
}

/** The orphans among the keys after `after`; with `go`, each removed from every namespace once it is checked again. */
export async function findOrphans(opts: OrphanOptions): Promise<OrphanReport> {
	const now = opts.now ?? Date.now;
	const started = now();
	const namespaces = [...(opts.namespaces ?? ORPHAN_NAMESPACES)];
	const limit = Math.min(ORPHAN_LIMIT_MAX, Math.max(1, Math.floor(opts.limit ?? ORPHAN_LIMIT)));
	const after = opts.after?.trim() || null;
	const io = { env: opts.env, fetch: opts.fetch };
	const errors: string[] = [];

	// 1. The keys each namespace holds after `after`. A run covers the keys every namespace listed in full: up to the first last key of a full page.
	const listed: Record<string, Listing> = {};
	const pages: Array<[string, Map<string, number | null>]> = [];
	for (const ns of namespaces) {
		const { keys, listing } = await listNamespace(ns, { after, limit, by: opts.by ?? "aggregate", io });
		listed[ns] = listing;
		pages.push([ns, keys]);
	}
	const ends = pages.filter(([ns]) => listed[ns].full).map(([, keys]) => [...keys.keys()].sort()[keys.size - 1]);
	const next = ends.length ? ends.sort()[0] : null;
	const keys = [...new Set(pages.flatMap(([, k]) => [...k.keys()]))].filter((k) => next === null || k <= next).sort();
	const rowsOf = (key: string) => Object.fromEntries(pages.map(([ns, k]) => [ns, k.has(key) ? (k.get(key) ?? null) : 0]));

	// 2. Each key's canonical id, and whether an address names it.
	const canonical = keys.length ? await canonicalKeys(opts.db) : new Map<string, string>();
	const known = keys.map((k) => canonical.get(k)).filter((id): id is string => Boolean(id));
	const named = known.length ? await aliased(opts.db, known) : new Set<string>();
	const orphans: Orphan[] = [];
	for (const key of keys) {
		const id = canonical.get(key) ?? null;
		if (id === null) orphans.push({ key, reason: "no canonical id", canonicalId: null, rows: rowsOf(key) });
		else if (!named.has(id)) orphans.push({ key, reason: "no alias", canonicalId: id, rows: rowsOf(key) });
	}
	const report: OrphanReport = { keys: keys.length, files: canonical.size, orphans, listed, removed: 0, next, errors };
	if (!opts.go || !orphans.length) return report;

	// 3. --go: every key checked again just before its rows go, and once more after.
	const share = opts.maxShare ?? ORPHAN_SHARE_MAX;
	if (keys.length >= SHARE_MIN_KEYS && orphans.length > share * keys.length) {
		report.refused = `${orphans.length} of the ${keys.length} keys are orphans, more than ${Math.round(share * 100)}%: the store and the database may be two setups' (--max-share raises the limit)`;
		return report;
	}
	const since = started - SKEW_MS;
	const madeNow = async (key: string): Promise<boolean | null> => {
		const made = await keysMadeSince(opts.db, since);
		return made === null ? null : made.has(key);
	};
	for (const o of orphans) {
		try {
			if (o.reason === "no canonical id") {
				const made = await madeNow(o.key);
				if (made !== false) {
					o.left = made === null ? `more than ${MADE_MAX} file rows were made during the run: no key without a canonical id is removed` : "a file row with this key was made during the run";
					continue;
				}
			} else if ((await aliased(opts.db, [o.canonicalId as string])).size) {
				o.left = "an address names the file again";
				continue;
			}
			o.removed = {};
			for (const ns of namespaces) {
				try {
					const { json } = await storeRequest(ns, "", { delete_by_filter: ["file", "Eq", o.key] }, io);
					const n = Number(json.rows_affected);
					o.removed[ns] = Number.isFinite(n) ? n : null;
				} catch (e) {
					if (!isMissing(e)) throw e;
					o.removed[ns] = 0;
				}
			}
			report.removed++;
			// An address that came back while the rows went: its file's records are to be written again.
			const back = o.reason === "no alias" ? (await aliased(opts.db, [o.canonicalId as string])).size > 0 : (await madeNow(o.key)) !== false;
			if (back) o.after = "an address named the file while its records were removed: write its records again (a records write or a rebuild)";
		} catch (e) {
			o.left = `failed: ${message(e)}`;
			errors.push(`${o.key}: ${message(e)}`);
		}
	}
	return report;
}

const USAGE = `scripts/source-store-orphans.ts: records in the source store that no file names any more.

  pnpm exec tsx scripts/source-store-orphans.ts --env <file> --accounts
  pnpm exec tsx scripts/source-store-orphans.ts --env <file> --user <id> [--list | --go] [--after <key>]
    [--limit <n>] [--by aggregate|ids] [--namespaces <a,b>] [--max-share <0..1>]

  --accounts    list the accounts that hold records, with how many files each holds
  --user        the account to go through: records are kept by account, one account a run
  --env         the env file of one setup: TURBOPUFFER_API_KEY (a Dev organization's),
                PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY
  --list        report the orphans (the default); nothing is written
  --go          remove each orphan's rows from every namespace, checking it again first
  --after       go on after this key (a run prints where to go on)
  --limit       keys a namespace lists in this run (default ${ORPHAN_LIMIT}, at most ${ORPHAN_LIMIT_MAX})
  --by          list keys with an aggregate (the default; ids if it fails) or by ids
  --namespaces  the namespaces (default ${ORPHAN_NAMESPACES.join(",")})
  --max-share   --go refuses when more than this share of the keys are orphans (default ${ORPHAN_SHARE_MAX})

Runs only against a Dev turbopuffer organization (scripts/store-baselines/org-guard.ts).`;

async function main(argv: string[]): Promise<number> {
	const has = (name: string) => argv.includes(`--${name}`);
	const value = (name: string) => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? (argv[i + 1] ?? "").trim() : "";
	};
	if (has("help") || !value("env")) {
		console.log(USAGE);
		return has("help") ? 0 : 1;
	}
	if (has("go") && has("list")) throw new Error("--list and --go: one or the other");
	const limit = has("limit") ? Number(value("limit")) : ORPHAN_LIMIT;
	if (!Number.isInteger(limit) || limit < 1 || limit > ORPHAN_LIMIT_MAX) throw new Error(`--limit takes a whole number from 1 to ${ORPHAN_LIMIT_MAX}`);
	const by = has("by") ? value("by") : "aggregate";
	if (by !== "aggregate" && by !== "ids") throw new Error("--by takes aggregate or ids");
	const maxShare = has("max-share") ? Number(value("max-share")) : ORPHAN_SHARE_MAX;
	if (!(maxShare >= 0 && maxShare <= 1)) throw new Error("--max-share takes a number from 0 to 1");
	const namespaces = has("namespaces") ? value("namespaces").split(",").map((s) => s.trim()).filter(Boolean) : [...ORPHAN_NAMESPACES];
	if (!namespaces.length) throw new Error("--namespaces names none");

	// Named through a variable: a test imports this file, so the production type
	// check reads it, and dotenv is only installed beside the dev tools.
	const dotenvModule = "dotenv";
	const { parse } = (await import(dotenvModule)) as { parse: (src: string) => Record<string, string> };
	const env: Env = parse(readFileSync(resolve(value("env")), "utf8"));
	const org = await assertDevOrganization({ env });
	console.log(`turbopuffer: ${org.why}`);
	const url = env.PUBLIC_SUPABASE_URL;
	const key = env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) throw new Error("the env file names no PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
	console.log(`database: ${new URL(url).host} (read only)`);
	const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

	if (has("accounts")) {
		const accounts = await holdingAccounts(db);
		for (const a of accounts) console.log(`${a.userId}\t${a.files} files\ta${a.accountKey}-*`);
		console.log(`${accounts.length} accounts hold records; go through one with --user <id>`);
		return 0;
	}
	if (!value("user")) throw new Error("--user <id> names the account to go through (--accounts lists them)");
	useAccountOf(value("user"));

	const go = has("go");
	const report = await findOrphans({ db, env, namespaces, after: value("after") || null, limit, go, by, maxShare });
	for (const [ns, l] of Object.entries(report.listed)) console.log(`${ns}: ${l.keys} keys by ${l.by}${l.full ? " (more after)" : ""}${l.why ? `; ${l.why}` : ""}`);
	console.log(`${report.keys} keys, ${report.files} canonical ids hashed, ${report.orphans.length} orphans`);
	for (const o of report.orphans) {
		const rows = Object.entries(o.rows)
			.map(([ns, n]) => `${ns} ${n ?? "?"}`)
			.join(", ");
		const done = o.removed
			? ` removed ${Object.entries(o.removed)
					.map(([ns, n]) => `${ns} ${n ?? "?"}`)
					.join(", ")}`
			: "";
		console.log(`${o.key}\t${o.reason}${o.canonicalId ? ` (${o.canonicalId})` : ""}\t${rows}${done}${o.left ? `\tleft: ${o.left}` : ""}${o.after ? `\t${o.after}` : ""}`);
	}
	if (report.refused) console.log(`--go refused: ${report.refused}`);
	if (go) console.log(`${report.removed} keys' records removed`);
	for (const e of report.errors) console.log(`error: ${e}`);
	console.log(report.next ? `go on with --after ${report.next}` : "every namespace was listed to its end");
	return report.refused || report.errors.length ? 1 : 0;
}

const invokedDirectly = /(^|[\\/])source-store-orphans\.[cm]?[jt]s$/.test(process.argv[1] ?? "");
if (invokedDirectly) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(err) => {
			console.error(err instanceof Error ? err.message : err);
			process.exit(2);
		},
	);
}
