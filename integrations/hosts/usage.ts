/**
 * What a host user has spent on the owner's account this month: the ledger
 * the per-role cap (integrations/hosts/billing.ts) is checked against.
 *
 * Why a ledger of its own (`host_usage`, migration
 * supabase/schema.sql) rather than a sum over an existing
 * one: a paid plan's cloud work is not metered per job anywhere today. The
 * only per-job credit record is the Free plan's trial table, which a paying
 * site owner never writes, and mcp_jobs carries no cost. So each job a
 * host session starts on the owner's account writes one row here, and the
 * cap counts these rows.
 *
 * Rows are written only for tier "site" (the owner's account pays under the
 * role's cap); tier "own" bills the user's own plan with no site cap.
 *
 * Storage is injected: Supabase in the routes, in memory in tests.
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { HostUsageReader } from "./session";

export interface HostUsageRow {
	id: string;
	connectionId: string;
	hostUserId: string;
	/** The account that pays (the site owner). */
	billingUserId: string;
	tool: string;
	credits: number;
	/** The mcp_jobs row the credits went to; null while it is only a reservation. */
	jobId: string | null;
	/** Epoch ms. */
	createdAt: number;
}

export interface HostUsageStore {
	/** Credits of every row for (connection, host user) created at or after `sinceMs`. */
	sumCredits(q: { connectionId: string; hostUserId: string; sinceMs: number }): Promise<number>;
	insert(row: Omit<HostUsageRow, "id">): Promise<HostUsageRow>;
	update(id: string, patch: { credits?: number; jobId?: string | null }): Promise<void>;
	remove(id: string): Promise<void>;
}

/** The ledger cannot be read (the migration is not applied yet, or the read failed). */
export class HostUsageUnavailableError extends Error {
	constructor(
		message: string,
		readonly missing: boolean,
	) {
		super(message);
		this.name = "HostUsageUnavailableError";
	}
}

/** Credits used by (connection, host user) since `since` (epoch ms; the session route passes the UTC month start). */
export async function readHostUsage(
	q: { connectionId: string; hostUserId: string; since: number },
	deps: { store?: HostUsageStore } = {},
): Promise<number> {
	const store = deps.store ?? createSupabaseHostUsageStore();
	const used = await store.sumCredits({ connectionId: q.connectionId, hostUserId: q.hostUserId, sinceMs: q.since });
	return Number.isFinite(used) && used > 0 ? used : 0;
}

/** The session summary's reader (integrations/hosts/session.ts) over this ledger. */
export function hostUsageReader(store: HostUsageStore): HostUsageReader {
	return ({ connectionId, hostUserId, monthStartMs }) => readHostUsage({ connectionId, hostUserId, since: monthStartMs }, { store });
}

export function createMemoryHostUsageStore(): HostUsageStore & { rows: Map<string, HostUsageRow> } {
	const rows = new Map<string, HostUsageRow>();
	return {
		rows,
		async sumCredits({ connectionId, hostUserId, sinceMs }) {
			let sum = 0;
			for (const r of rows.values()) {
				if (r.connectionId === connectionId && r.hostUserId === hostUserId && r.createdAt >= sinceMs) sum += r.credits;
			}
			return sum;
		},
		async insert(row) {
			const saved = { ...row, id: randomUUID() };
			rows.set(saved.id, saved);
			return { ...saved };
		},
		async update(id, patch) {
			const r = rows.get(id);
			if (!r) return;
			if (patch.credits !== undefined) r.credits = patch.credits;
			if (patch.jobId !== undefined) r.jobId = patch.jobId;
		},
		async remove(id) {
			rows.delete(id);
		},
	};
}

const TABLE = "host_usage";
const PAGE = 1000;
/** A month of one host user's rows is far below this; past it the read refuses rather than undercount. */
const MAX_PAGES = 50;

/** Postgres undefined_table, PostgREST's "not in the schema cache" for a table or a column. */
function isMissingRelation(error: { code?: string; message?: string }): boolean {
	return error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || error.code === "PGRST204";
}

function unavailable(what: string, error: { code?: string; message?: string }): HostUsageUnavailableError {
	return new HostUsageUnavailableError(`host usage: ${what} failed: ${error.message ?? "unknown"}`, isMissingRelation(error));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createSupabaseHostUsageStore(db?: SupabaseClient): HostUsageStore {
	const client = () => db ?? getServiceSupabase();
	return {
		async sumCredits({ connectionId, hostUserId, sinceMs }) {
			// A non-uuid site id is a Postgres cast error; it simply has no rows.
			if (!UUID.test(connectionId)) return 0;
			let sum = 0;
			for (let page = 0; page < MAX_PAGES; page++) {
				const { data, error } = await client()
					.from(TABLE)
					.select("credits")
					.eq("connection_id", connectionId)
					.eq("host_user_id", hostUserId)
					.gte("created_at", new Date(sinceMs).toISOString())
					.order("created_at", { ascending: true })
					.order("id", { ascending: true })
					.range(page * PAGE, page * PAGE + PAGE - 1);
				if (error) throw unavailable("read", error);
				const rows = (data ?? []) as Array<{ credits: number | string | null }>;
				for (const r of rows) {
					const n = Number(r.credits ?? 0);
					if (Number.isFinite(n) && n > 0) sum += n;
				}
				if (rows.length < PAGE) return sum;
			}
			throw new HostUsageUnavailableError("host usage: too many rows to sum", false);
		},
		async insert(row) {
			const { data, error } = await client()
				.from(TABLE)
				.insert({
					connection_id: row.connectionId,
					host_user_id: row.hostUserId,
					billing_user_id: row.billingUserId,
					tool: row.tool,
					credits: row.credits,
					job_id: row.jobId,
					created_at: new Date(row.createdAt).toISOString(),
				})
				.select("id")
				.single();
			if (error || !data) throw unavailable("insert", error ?? { message: "no row" });
			return { ...row, id: (data as { id: string }).id };
		},
		async update(id, patch) {
			const set: Record<string, unknown> = {};
			if (patch.credits !== undefined) set.credits = patch.credits;
			if (patch.jobId !== undefined) set.job_id = patch.jobId;
			if (!Object.keys(set).length) return;
			const { error } = await client().from(TABLE).update(set).eq("id", id);
			if (error) throw unavailable("update", error);
		},
		async remove(id) {
			const { error } = await client().from(TABLE).delete().eq("id", id);
			if (error) throw unavailable("delete", error);
		},
	};
}
