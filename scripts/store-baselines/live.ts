/**
 * The live database for a capture: a service client that only reads, with a
 * timeout on every request and a count of what each table was asked, the
 * bounded listing that picks the files, and each file's rows read the way
 * the records writer reads them. Used by scripts/store-baselines.ts --plan,
 * --capture and --compare --reader rows; never by the tests.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readFileRows } from "../../lib/source/store/write";
import { type FileDump, trialCanonical } from "./dump";

/** One request's limit. A reader whose request runs past it fails, and its query is recorded with the error. */
export const REQUEST_MS = 20_000;

export interface LiveStats {
	requests: number;
	bytes: number;
	/** Requests by table or RPC. */
	byPath: Map<string, number>;
	refused: string[];
}

/**
 * The service client, read-only: GET and HEAD, and POST only to /rpc/ (the
 * search functions read). Anything else is refused before it is sent, as is
 * any request that names information_schema or a pg_ catalog.
 */
export function readOnlyClient(env: Record<string, string | undefined> = process.env): { db: SupabaseClient; stats: LiveStats } {
	const url = (env.PUBLIC_SUPABASE_URL ?? "").trim();
	const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
	if (!url || !key) throw new Error("PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed (.env.local)");
	const stats: LiveStats = { requests: 0, bytes: 0, byPath: new Map(), refused: [] };
	const guarded = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
		const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const method = (init.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
		const path = target.pathname.replace(/^\/rest\/v1\//, "");
		const reads = method === "GET" || method === "HEAD" || (method === "POST" && path.startsWith("rpc/"));
		if (!reads || /information_schema|(^|[/.])pg_/i.test(`${target.pathname}${target.search}`)) {
			stats.refused.push(`${method} ${path}`);
			throw new Error(`refused ${method} ${path}: a capture only reads`);
		}
		stats.requests += 1;
		stats.byPath.set(path, (stats.byPath.get(path) ?? 0) + 1);
		const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(REQUEST_MS)]) : AbortSignal.timeout(REQUEST_MS);
		const res = await fetch(input, { ...init, signal });
		const length = Number(res.headers.get("content-length"));
		if (Number.isFinite(length)) stats.bytes += length;
		return res;
	};
	const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: guarded } });
	return { db, stats };
}

export interface PickedFile {
	provider: string;
	fileId: string;
	durationSec: number | null;
	transcript: boolean;
	cards: number;
}

/**
 * Up to `n` files this user indexed, newest first: those with a transcript
 * and cards first. One listing of at most 3n index rows, then two one-row
 * reads a candidate.
 */
export async function pickFiles(db: SupabaseClient, userId: string, n: number): Promise<PickedFile[]> {
	const { data, error } = await db
		.from("source_vision_index")
		.select("provider, provider_file_id, duration_sec, indexed_at")
		.eq("user_id", userId)
		.eq("status", "done")
		.order("indexed_at", { ascending: false })
		.limit(n * 3);
	if (error) throw new Error(`source_vision_index: ${error.message}`);
	const picked: PickedFile[] = [];
	for (const row of (data ?? []) as Array<Record<string, unknown>>) {
		const provider = String(row.provider ?? "");
		const fileId = String(row.provider_file_id ?? "");
		if (!provider || !fileId) continue;
		const [t, b] = await Promise.all([
			db.from("external_media_transcripts").select("provider").eq("provider_file_id", fileId).limit(1),
			db.from("source_card_builds").select("cards").eq("provider", provider).eq("provider_file_id", fileId).maybeSingle(),
		]);
		const duration = Number(row.duration_sec);
		picked.push({
			provider,
			fileId,
			durationSec: Number.isFinite(duration) && duration > 0 ? duration : null,
			transcript: Array.isArray(t.data) && t.data.length > 0,
			cards: Number((b.data as { cards?: unknown } | null)?.cards) || 0,
		});
	}
	const score = (f: PickedFile) => Number(f.transcript) + Number(f.cards > 0);
	return picked
		.map((f, i) => ({ f, i }))
		.sort((a, b) => score(b.f) - score(a.f) || a.i - b.i)
		.slice(0, n)
		.map(({ f }) => f);
}

/**
 * One file's rows, as the records writer reads them, as a dump. What the
 * writer also reads from the store's people namespaces (face and look people,
 * which voices have a vector) is not in it: a trial's records have no face or
 * look person and no voice vector.
 */
export async function dumpFile(db: SupabaseClient, address: { provider: string; fileId: string }): Promise<FileDump & { any: boolean }> {
	const read = await readFileRows(db, address);
	return { address, canonical: trialCanonical(address), rows: read.rows, opts: read.opts, any: read.any };
}
