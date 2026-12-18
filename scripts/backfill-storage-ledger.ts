/**
 * Fill the storage ledger from HighLevel's listing of every user's folder in
 * our shared location (integrations/highlevel/shared-ledger-sync.ts). Storage usage counts
 * those bytes, so this has to run before STORAGE_USAGE_ENFORCE=1.
 *
 * Usage:
 *   npx tsx scripts/backfill-storage-ledger.ts                # dry run (default)
 *   npx tsx scripts/backfill-storage-ledger.ts --user <id>    # one account
 *   npx tsx scripts/backfill-storage-ledger.ts --apply        # write
 *
 * Only adds rows and sizes; it never deletes or marks anything deleted.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const USER = flag("--user");

function flag(name: string): string | undefined {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

function gb(bytes: number): string {
	return `${(bytes / 1e9).toFixed(2)} GB`;
}

async function main() {
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { getSharedGhlToken } = await import("../integrations/highlevel/shared-storage");
	const { fillLedgerSizesFromCdn, sharedGhlUsersToSync, syncSharedGhlLedgerForUser } = await import(
		"../integrations/highlevel/shared-ledger-sync"
	);
	const supabase = getServiceSupabase();
	const cdn = await fillLedgerSizesFromCdn(supabase, { limit: 100_000, apply: APPLY });
	console.log(`CDN sizes: ${cdn.sized} of ${cdn.checked} unsized rows ${APPLY ? "filled" : "can be filled"}`);
	let token: string;
	try {
		token = await getSharedGhlToken();
	} catch (err) {
		console.log(`Skipping the folder walk: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}
	const users = await sharedGhlUsersToSync(supabase, token, 100_000);
	if (!users) throw new Error("Could not list the shared location's root folders");
	const todo = USER ? users.filter((u) => u.userId === USER) : users;
	console.log(`${todo.length} user folder(s) in the shared location${APPLY ? "" : " (dry run)"}`);
	let listedBytes = 0;
	let inserted = 0;
	let sized = 0;
	for (const user of todo) {
		const out = await syncSharedGhlLedgerForUser({ supabase, token, ...user, apply: APPLY });
		listedBytes += out.listedBytes;
		inserted += out.inserted;
		sized += out.sized;
		console.log(
			`${out.userId}  files ${out.listed}  ${gb(out.listedBytes)}  +${out.inserted} rows  +${out.sized} sizes  ${out.unlisted} unlisted${out.error ? `  ERROR ${out.error}` : ""}`,
		);
	}
	console.log(`total ${gb(listedBytes)} listed; ${inserted} rows and ${sized} sizes ${APPLY ? "written" : "would be written"}`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
