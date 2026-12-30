/**
 * Report — and only on explicit demand, delete — remote objects nothing
 * references any more.
 *
 * Usage:
 *   npx tsx scripts/reconcile-storage-orphans.ts                 # dry run (default)
 *   npx tsx scripts/reconcile-storage-orphans.ts --user <id>     # scope to one account
 *   npx tsx scripts/reconcile-storage-orphans.ts --min-age 30    # protect anything newer
 *   npx tsx scripts/reconcile-storage-orphans.ts --apply --yes   # actually delete
 *
 * A dry run is the default and `--apply` alone is not enough: deleting needs
 * `--yes` as well. That is deliberate. The inputs are a user's saved templates
 * and renders, and a reconcile that guesses wrong destroys footage with no undo,
 * so the second flag exists to make "I read the report" an explicit act rather
 * than a habit of appending a flag.
 */

import { config } from "dotenv";
import type { LedgerObject } from "../lib/storage/object-ledger";

config({ path: ".env.local" });

const args = process.argv.slice(2);
const APPLY = args.includes("--apply") && args.includes("--yes");
const WANTS_APPLY = args.includes("--apply");
const USER = flag("--user");
const MIN_AGE = Number(flag("--min-age") ?? "") || undefined;
const LIMIT = Number(flag("--limit") ?? "") || 5000;

function flag(name: string): string | undefined {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
}

function mb(bytes: number): string {
	return `${(bytes / 1e6).toFixed(1)} MB`;
}

async function main() {
	const { createClient } = await import("@supabase/supabase-js");
	const { accountStores } = await import("../lib/storage/account");
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) throw new Error("Missing Supabase env vars");
	const supabase = createClient(url, key);

	const { listLedgerObjects, markStorageObjectDeleted } = await import(
		"../lib/storage/object-ledger"
	);
	const { collectReferenceText, planReconcile, RECONCILE_MIN_AGE_DAYS } =
		await import("../lib/storage/reconcile");

	if (WANTS_APPLY && !APPLY) {
		console.log(
			"--apply requires --yes as well. Read the report first, then re-run.\n",
		);
	}
	console.log(
		`Mode: ${APPLY ? "APPLY (will delete)" : "dry run"} · protecting objects newer than ${MIN_AGE ?? RECONCILE_MIN_AGE_DAYS} days\n`,
	);

	const objects = await listLedgerObjects(
		{ userId: USER, limit: LIMIT },
		supabase,
	);
	if (objects.length === 0) {
		console.log("No recorded storage objects. Nothing to reconcile.");
		return;
	}

	// Group by user: references are per-account, and scanning one user's tables
	// against another's objects would call everything unreferenced.
	const byUser = new Map<string, typeof objects>();
	for (const object of objects) {
		const list = byUser.get(object.userId) ?? [];
		list.push(object);
		byUser.set(object.userId, list);
	}

	let totalCandidates = 0;
	let totalBytes = 0;
	let deleted = 0;

	for (const [userId, userObjects] of byUser) {
		const missing: string[] = [];
		const { text, sources } = await collectReferenceText(
			supabase,
			userId,
			(table, message) => missing.push(`${table} (${message})`),
		);
		const report = planReconcile({
			objects: userObjects,
			referenceText: text,
			sources,
			minAgeDays: MIN_AGE,
			storeDeletes: (store) => Boolean(accountStores().find((s) => s.id === store)?.deleteObject),
		});

		console.log(`── user ${userId}`);
		console.log(
			`   examined ${report.examined} · referenced ${report.referenced} · too young ${report.tooYoung} · unreferenced-but-unidentifiable ${report.notDeletable.length} · candidates ${report.candidates.length} (${mb(report.candidateBytes)})`,
		);
		console.log(
			`   reference sources searched: ${sources.join(", ") || "none"}`,
		);
		if (missing.length > 0) {
			// A source that failed to read is a source that protected nothing. Say so
			// loudly: this is the one way the report can be wrong in the unsafe
			// direction.
			console.log(`   ⚠ COULD NOT SEARCH: ${missing.join("; ")}`);
			console.log("   ⚠ Candidates below may be referenced by those tables.");
		}

		for (const candidate of report.candidates) {
			const o = candidate.object;
			console.log(
				`   ${APPLY ? "delete" : "[dry-run] would delete"} ${o.provider} ${o.kind ?? "?"} ${mb(o.sizeBytes ?? 0)} ${o.url}`,
			);
			if (!APPLY) continue;
			if (missing.length > 0) {
				console.log(
					"   skipped: refusing to delete when a source could not be read",
				);
				continue;
			}
			try {
				await deleteObject(o);
				await markStorageObjectDeleted(o.id, "unreferenced", supabase);
				deleted++;
			} catch (err) {
				console.log(
					`   FAILED: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		totalCandidates += report.candidates.length;
		totalBytes += report.candidateBytes;
	}

	console.log(
		`\n${APPLY ? `Deleted ${deleted} of ${totalCandidates}` : `Would delete ${totalCandidates}`} object(s), ${mb(totalBytes)}.`,
	);
	if (!APPLY && totalCandidates > 0) {
		console.log("Re-run with --apply --yes to delete them.");
	}
}

/** Delete through the object's own store. Throws so the caller can leave the row untouched. */
async function deleteObject(object: LedgerObject): Promise<void> {
	// Each account store deletes its own (lib/storage/account): Supabase by
	// bucket and path, HighLevel by media and location id, S3 by key. Every
	// store, not only the ones this install writes to: old rows stay deletable.
	const { ALL_ACCOUNT_STORES } = await import("../lib/storage/account");
	const store = ALL_ACCOUNT_STORES.find((s) => s.id === object.store);
	if (!store?.deleteObject || !object.ref) throw new Error(`refusing to delete from store ${object.store}`);
	await store.deleteObject(object.ref, object);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
