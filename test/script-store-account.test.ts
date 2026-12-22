/**
 * Scripts and the search store's accounts (scripts/store-account.ts): a
 * store request made for no account throws, so every script that reaches the
 * store says whose part of it it works in. No network, no database.
 *
 *   pnpm exec tsx --test test/script-store-account.test.ts
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { currentStoreAccount, storeAccountKey, useStoreAccountForProcess } from "../lib/source/store/account";
import { accountFlag, holdingAccounts, inHoldersOf, TRIAL_STORE_USER, useAccountOf, useTrialAccount } from "../scripts/store-account";
import { fakeTables } from "./helpers/fake-tables";

const read = (path: string) => readFileSync(path, "utf8");

function scriptFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return scriptFiles(path);
		return /\.(c|m)?ts$/.test(name) ? [path] : [];
	});
}

/** What reaches the store when called: a request, a store over the network, or the store's own writers and readers. */
const REACHES =
	/\b(storeRequest|storeUpsert|turbopufferStore|countLookWindows|countDetections|putLookWindows|putDetections|putPeople|putSpeakers|clearFilePeople|forgetUserFiles|rebuildFile|verifyFile|deleteTrialNamespaces|exportFile|dryRunFile)\(/;
/** How a script names its account. */
const NAMES = /\b(useAccountOf|useTrialAccount|inHoldersOf|withStoreAccount|withStoreAccountKey)\(/;

test("every script that reaches the store names the account it works in", () => {
	const reaching = scriptFiles("scripts").filter((path) => REACHES.test(read(path)));
	assert.ok(reaching.length >= 9, `the scripts that reach the store were found (${reaching.length})`);
	// The proof is run by rebuild-source-store.ts, which names the account before it calls it.
	const through: Record<string, string> = { "scripts/source-bundles/proof.ts": "scripts/rebuild-source-store.ts" };
	for (const path of reaching) {
		const at = through[path] ?? path;
		assert.match(read(at), NAMES, `${path} reaches the store: it (or ${at}) names an account first`);
	}
	const rebuild = read("scripts/rebuild-source-store.ts");
	assert.ok(rebuild.indexOf("useTrialAccount(given, log);") < rebuild.indexOf("await runProof("), "the proof runs in the trial account");
});

test("the flag, the trial account and one person's account", () => {
	assert.equal(accountFlag(["--go", "--account", "u1"]), "u1");
	assert.equal(accountFlag(["--go"]), null);
	assert.equal(accountFlag(["--account", "--go"]), null, "a flag is not a value");
	const lines: string[] = [];
	try {
		assert.equal(useAccountOf("u1", (l) => lines.push(l)), storeAccountKey("u1"));
		assert.equal(currentStoreAccount(), storeAccountKey("u1"));
		assert.match(lines[0], /^store account: a[0-9a-f]{24}-\* \(user u1\)$/);
		assert.equal(useTrialAccount(["--files", "3"], () => {}), storeAccountKey(TRIAL_STORE_USER));
		assert.equal(useTrialAccount(["--account", "u2"], () => {}), storeAccountKey("u2"));
		assert.throws(() => useAccountOf("  "), /user id is needed/);
	} finally {
		useStoreAccountForProcess(null);
	}
});

test("a file is worked on once in every account that holds it, and nobody's file not at all", async () => {
	const a = storeAccountKey("ana");
	const b = storeAccountKey("ben");
	const db = fakeTables({
		source_store_holders: [
			{ account_key: a, canonical_id: "f1", user_id: "ana" },
			{ account_key: b, canonical_id: "f1", user_id: "ben" },
			{ account_key: a, canonical_id: "f2", user_id: "ana" },
		],
	});
	// biome-ignore lint/suspicious/noExplicitAny: stands in for SupabaseClient
	const client = db.client as any;
	const seen: Array<[string, string | null]> = [];
	assert.equal(await inHoldersOf(client, "f1", async (key) => void seen.push([key, currentStoreAccount()])), 2);
	assert.deepEqual(seen.sort(), [[a, a], [b, b]].sort(), "each run is inside that holder's account");
	assert.equal(currentStoreAccount(), null, "and no account is left set after");
	assert.equal(await inHoldersOf(client, "f9", async () => assert.fail("nobody holds it")), 0);
	assert.deepEqual(await holdingAccounts(client), [
		{ userId: "ana", accountKey: a, files: 2 },
		{ userId: "ben", accountKey: b, files: 1 },
	]);
});

test("rebuild and export work in each file's own accounts; orphans go through one account a run", () => {
	const rebuild = read("scripts/rebuild-source-store.ts");
	assert.match(rebuild, /const live = target\.kind !== "trial";/);
	assert.match(rebuild, /if \(!live\) useTrialAccount\(given, log\);\s+else if \(account\) useAccountOf\(account, log\);/);
	assert.match(rebuild, /else if \(\(await inHoldersOf\(holders, id, one\)\) === 0\) \{\s+unheld \+= 1;/);
	const exported = read("scripts/export-source-records.ts");
	assert.match(exported, /const ownerOf = \(f: \{ provider: string; fileId: string \}\): string \| null => args\.user \?\? account \?\? owners\.get\(/);
	assert.match(exported, /await withStoreAccount\(owner, \(\) => exportFile\(db, f, /);
	assert.match(exported, /await withStoreAccount\(owner, \(\) => dryRunFile\(db, f, /);
	assert.match(exported, /if \(!owner\) \{\s+tally\.skipped \+= 1;/, "a file with no owner on record is passed over, not written to somebody's account");
	const orphans = read("scripts/source-store-orphans.ts");
	assert.match(orphans, /if \(!value\("user"\)\) throw new Error\("--user <id> names the account to go through/);
	assert.ok(orphans.indexOf('useAccountOf(value("user"));') < orphans.indexOf("const report = await findOrphans("));
});
