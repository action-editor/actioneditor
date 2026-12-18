/**
 * Fill the lane columns of the live mcp_jobs rows written before the lanes
 * migration's fill trigger (supabase/schema.sql,
 * header step 6). Run it after the push. Finished rows keep empty lanes:
 * nothing claims them.
 *
 * Usage:
 *   npx tsx scripts/backfill-mcp-job-lanes.ts                    # dry run (default): counts
 *   npx tsx scripts/backfill-mcp-job-lanes.ts --apply            # fill, 500 rows per call
 *   npx tsx scripts/backfill-mcp-job-lanes.ts --apply --refill   # recompute the filled ones too
 *
 * Each call is public.mcp_jobs_backfill_lanes: the next 500 pending, running
 * or paused rows by created_at, saved again with `set tool = tool`, which
 * fires the fill trigger without writing args or moving updated_at. Rows
 * another writer holds at that moment are skipped; the next pass takes them.
 * --refill is for a mapping change or a new app.job_soft_pin_ms.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const REFILL = args.includes("--refill");

/** The RPC caps a call at 500 rows as well. */
const BATCH = 500;
/** Between calls, so the claimers and heartbeats on the table come first. */
const PAUSE_MS = 250;
/** Passes over the unfilled rows; one normally does it. */
const MAX_PASSES = 5;
const LIVE = ["pending", "running", "paused"];

type Supabase = ReturnType<typeof import("../lib/supabase/service").getServiceSupabase>;

interface BackfillRow {
	filled: number;
	last_created_at: string | null;
	last_id: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function countLive(supabase: Supabase, unfilledOnly: boolean): Promise<number> {
	let query = supabase.from("mcp_jobs").select("id", { count: "exact", head: true }).in("status", LIVE);
	if (unfilledOnly) query = query.is("lane_version", null);
	const { count, error } = await query;
	if (error) {
		if (/lane_version/.test(error.message)) {
			throw new Error(`${error.message}. Push the lanes migration first (steps 2-5 in its header).`);
		}
		throw new Error(`count: ${error.message}`);
	}
	return count ?? 0;
}

/** One walk over the live rows, oldest first. Returns the rows it filled. */
async function pass(supabase: Supabase, refill: boolean): Promise<number> {
	let afterCreatedAt: string | null = null;
	let afterId: string | null = null;
	let total = 0;
	for (;;) {
		const { data, error } = await supabase.rpc("mcp_jobs_backfill_lanes", {
			p_limit: BATCH,
			p_after_created_at: afterCreatedAt,
			p_after_id: afterId,
			p_refill: refill,
		});
		if (error) throw new Error(`mcp_jobs_backfill_lanes: ${error.message}`);
		const row = (Array.isArray(data) ? data[0] : data) as BackfillRow | null | undefined;
		const filled = Number(row?.filled ?? 0);
		if (!filled || !row?.last_created_at) break;
		total += filled;
		// Kept as the server's text: a Date would drop the microseconds and
		// the next call would take the last rows again.
		afterCreatedAt = row.last_created_at;
		afterId = row.last_id;
		console.log(`  ${total} rows, through ${afterCreatedAt}`);
		await sleep(PAUSE_MS);
	}
	return total;
}

async function main() {
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const supabase = getServiceSupabase();
	const live = await countLive(supabase, false);
	const unfilled = await countLive(supabase, true);
	console.log(`${live} live rows (pending, running, paused), ${unfilled} without lanes`);
	if (!APPLY) {
		console.log(`Dry run. Rerun with --apply to fill them${REFILL ? " and recompute the rest" : ""}.`);
		return;
	}
	if (REFILL) {
		const refilled = await pass(supabase, true);
		console.log(`refill: ${refilled} of ${live} live rows recomputed (a row a writer held was skipped; rerun to take it)`);
	}
	for (let i = 1; i <= MAX_PASSES; i++) {
		const left = await countLive(supabase, true);
		if (left === 0) break;
		console.log(`pass ${i}: ${left} rows without lanes`);
		const filled = await pass(supabase, false);
		// What is left is held by writers: give them a moment.
		if (filled < left) await sleep(2_000);
	}
	const left = await countLive(supabase, true);
	if (left > 0) {
		console.log(`${left} live rows still without lanes (held by writers through every pass); rerun.`);
		process.exitCode = 1;
		return;
	}
	console.log("Every live row has its lanes.");
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
