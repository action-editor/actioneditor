/**
 * Re-run the entitlement sync for every user, so each one has a
 * `user_entitlements` row and `users.has_upgraded` / `max_storage_bytes`
 * match what they hold (PayPal, lifetime licences, plans kept from before 2026-10-31,
 * comps and team seats).
 *
 * Usage:
 *   npx tsx scripts/reconcile-entitlements.ts                 # dry run (default)
 *   npx tsx scripts/reconcile-entitlements.ts --user <id>     # one account
 *   npx tsx scripts/reconcile-entitlements.ts --apply         # write
 *   npx tsx scripts/reconcile-entitlements.ts --apply --skip <id>,<id>  # leave some alone
 *
 * The dry run prints every user whose stored paid bit or storage cap would
 * change. Read it before `--apply`: a wrong sync turns paying users free.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const USER = flag("--user");
const SKIP = new Set((flag("--skip") ?? "").split(",").filter(Boolean));

function flag(name: string): string | undefined {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

function gb(bytes: number | null | undefined): string {
	return bytes == null ? "—" : `${(Number(bytes) / 1024 ** 3).toFixed(2)} GB`;
}

async function main() {
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { syncUserEntitlements } = await import("../lib/plan/entitlements");
	const supabase = getServiceSupabase();

	let query = supabase
		.from("users")
		.select("id, email, has_upgraded, max_storage_bytes")
		.order("id", { ascending: true });
	if (USER) query = query.eq("id", USER);
	const { data: users, error } = await query;
	if (error) throw error;

	let changed = 0;
	let failed = 0;
	for (const u of users ?? []) {
		if (SKIP.has(u.id as string)) {
			console.log(`skip   ${u.id}`);
			continue;
		}
		try {
			const e = await syncUserEntitlements(supabase, {
				internalUserId: u.id as string,
				// Every user gets their own pass; cascading would sync members twice.
				skipTeamCascade: true,
				dryRun: !APPLY,
			});
			const paid = e.hasUpgraded;
			const cap = Number(e.maxStorageBytes);
			const paidChange = paid !== Boolean(u.has_upgraded);
			const capChange = cap !== Number(u.max_storage_bytes);
			const label = `${u.id} ${u.email ?? ""}`.trim();
			if (paidChange || capChange) changed++;
			console.log(
				`${paidChange || capChange ? "CHANGE" : "same  "} ${label}` +
					` paid ${Boolean(u.has_upgraded)}→${paid}` +
					` cap ${gb(u.max_storage_bytes as number)}→${gb(cap)}` +
					` features [${e.grants.features.join(",")}]` +
					` products [${e.activeMemberships.map((m) => m.productId).join(",")}]`,
			);
		} catch (err) {
			failed++;
			console.error(`FAILED ${u.id}:`, err instanceof Error ? err.message : err);
		}
	}
	console.log(
		`\n${APPLY ? "Applied" : "Dry run"}: ${users?.length ?? 0} users, ${changed} with a paid/cap change, ${failed} failed.`,
	);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
