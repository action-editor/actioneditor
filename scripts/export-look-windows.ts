/**
 * Look-alike windows: the rows Postgres keeps (times, no vector) against the
 * records the source store holds (lib/source/store/look.ts), per file. A
 * window is written to the store before its row, so the counts agree unless
 * a row was written before the vectors moved to the store or a record was
 * removed; a file that differs is one to run Vision Index on again.
 *
 * Usage:
 *   npx tsx scripts/export-look-windows.ts               compare the newest 200 indexed files
 *   npx tsx scripts/export-look-windows.ts --files 20    at most this many
 *   npx tsx scripts/export-look-windows.ts --selftest    write, count, search and delete made-up windows in a namespace of its own
 *
 * Needs TURBOPUFFER_API_KEY in .env.local. One file at a time, a pause
 * between files. Files are named by their store key, never by id or name.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

const args = process.argv.slice(2);
const MAX_FILES = Number(args[args.indexOf("--files") + 1]) || 200;
const PAUSE_MS = 500;

async function selftest() {
	const { lookRecords, LOOK_SCHEMA } = await import("@/lib/source/store/look");
	const { storeUpsert, storeRequest } = await import("@/lib/source/store/turbopuffer");
	(await import("./store-account")).useTrialAccount(args);
	const ns = "selftest-look-clip-v1";
	const unit = (seed: number) => {
		let x = seed;
		const v = Array.from({ length: 512 }, () => {
			x = (x * 1103515245 + 12345) % 2147483648;
			return x / 2147483648 - 0.5;
		});
		const n = Math.hypot(...v);
		return v.map((a) => a / n);
	};
	const windows = Array.from({ length: 30 }, (_, i) => ({ t0: i * 4, t1: i * 4 + 4, embedding: unit(i + 1) }));
	const rows = await lookRecords("selftest", "file-a", windows);
	const extra = { distance_metric: "cosine_distance", schema: LOOK_SCHEMA };
	try {
		console.log("write 12 + 18:", JSON.stringify([await storeUpsert(ns, rows.slice(0, 12), extra), await storeUpsert(ns, rows.slice(12), extra)]));
		console.log("the first 12 again:", JSON.stringify(await storeUpsert(ns, rows.slice(0, 12), extra)));
		const count = await storeRequest(ns, "/query", { aggregate_by: { n: ["Count"] }, filters: ["file", "Eq", rows[0].file] });
		console.log(`count: ${JSON.stringify(count.json.aggregations)} in ${count.ms} ms (30 expected)`);
		const near = await storeRequest(ns, "/query", {
			rank_by: ["look", "ANN", windows[7].embedding],
			filters: ["file", "Eq", rows[0].file],
			limit: 3,
			include_attributes: ["t0_ms", "t1_ms", "model"],
		});
		console.log(`nearest to the window at 28 s: ${JSON.stringify(near.json.rows)} in ${near.ms} ms`);
	} finally {
		console.log(`deleted ${ns} in ${(await storeRequest(ns, "", undefined, { method: "DELETE" })).ms} ms`);
	}
}

async function main() {
	if (args.includes("--selftest")) return selftest();
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const { countLookWindows, storeFileKey, LOOK_MODEL } = await import("@/lib/source/store/look");
	const supabase = getServiceSupabase();
	// Records are kept by account: with --user, that person's; else each file is counted in every account that holds it.
	const { useAccountOf } = await import("./store-account");
	const { holdersOfAddress } = await import("@/lib/source/store/holder-copy");
	const { withStoreAccountKey } = await import("@/lib/source/store/account");
	const user = args.includes("--user") ? (args[args.indexOf("--user") + 1] ?? "").trim() : "";
	if (user) useAccountOf(user);
	const { data: files, error } = await supabase
		.from("source_segment_index")
		.select("provider, provider_file_id")
		.eq("status", "done")
		.order("indexed_at", { ascending: false })
		.limit(MAX_FILES);
	if (error) throw new Error(error.message);
	const totals = { files: 0, same: 0, differ: 0 };
	for (const f of (files ?? []) as Array<{ provider: string; provider_file_id: string }>) {
		const provider = f.provider;
		const fileId = f.provider_file_id;
		const key = await storeFileKey(provider, fileId);
		const { count } = await supabase
			.from("source_segment_embeddings")
			.select("t0", { count: "exact", head: true })
			.eq("provider", provider)
			.eq("provider_file_id", fileId)
			.eq("model", LOOK_MODEL);
		const inRows = count ?? 0;
		// A namespace nothing was written to yet answers 404: nothing stored.
		const counts: number[] = [];
		if (user) counts.push(await countLookWindows(provider, fileId).catch(() => 0));
		else for (const holder of await holdersOfAddress(supabase, { provider, fileId })) counts.push(await withStoreAccountKey(holder, () => countLookWindows(provider, fileId)).catch(() => 0));
		const same = counts.length > 0 && counts.every((n) => n === inRows);
		totals.files++;
		if (same) totals.same++;
		else totals.differ++;
		const held = counts.length ? `${counts.join(", ")} records${user ? "" : ` in ${counts.length} account(s)`}` : "held by no account";
		console.log(`${key}: ${inRows} rows, ${held}${same ? "" : "  <- differ"}`);
		await new Promise((r) => setTimeout(r, PAUSE_MS));
	}
	console.log(JSON.stringify(totals));
	if (totals.differ) console.log("Run Vision Index again on the files that differ.");
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	},
);
