/**
 * The source store made again from bundle files (plan safeguard F1;
 * "Bundle files, rebuild and
 * export: what is built"; lib/source/store/bundle-rebuild.ts).
 *
 *   pnpm exec tsx scripts/rebuild-source-store.ts --proof [--files 5] [--dir .tmp/rebuild-proof-<stamp>]
 *       The proof, on the Dev organization with synthetic files only (scripts/source-bundles/proof.ts).
 *
 *   pnpm exec tsx scripts/rebuild-source-store.ts (--file <id> ... | --files <a,b> | --all) [--from-dir <dir>] [--into <prefix>]
 *       Rebuild into trial namespaces: `<prefix>-text`, `<prefix>-look`, ... (rebuild-<stamp> unless named).
 *
 *   pnpm exec tsx scripts/rebuild-source-store.ts (--file ... | --all) --production
 *       Rebuild into the live namespaces: only when the organization check tells the key as production's.
 *
 *   pnpm exec tsx scripts/rebuild-source-store.ts --verify (--file ... | --all) [--into <prefix>]
 *       Compare what the bundles hold with what the namespaces hold (live unless --into), by id and
 *       digest; writes nothing. Exits 1 when anything differs.
 *
 *   pnpm exec tsx scripts/rebuild-source-store.ts --delete-trial <prefix>
 *
 * Records are kept by account (lib/source/store/account.ts). The proof and the trial namespaces
 * are an account no person has (or --account <user id>'s). The live namespaces are each file's own
 * holders': a bundle is rebuilt, or verified, once in every account that holds its file
 * (source_store_holders), and a file nobody holds is passed over. --account <user id> with
 * --production works in that one account only.
 *
 * Bundles are read from the private bucket (the service role in .env.local) unless --from-dir names
 * a local copy (<dir>/derived/{canonical id}/...). Never prints a key.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { join } from "node:path";
import { type BundleStorage, defaultBundleStorage, listBundleIds, readFileBundle } from "../lib/source/store/bundle-files";
import { deleteTrialNamespaces, type RebuildTarget, rebuildFile, rebuildTarget, trialNamespaces, verifyFile } from "../lib/source/store/bundle-rebuild";
import { ArgsError, parseRebuildArgs } from "./source-bundles/args";
import { accountFlag, inHoldersOf, useAccountOf, useTrialAccount } from "./store-account";
import { dirBundleStorage } from "./source-bundles/dir-storage";
import { runProof } from "./source-bundles/proof";
import { checkOrganization } from "./store-baselines/org-guard";

const stampNow = () =>
	new Date()
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "")
		.toLowerCase();

async function main(): Promise<number> {
	const dotenvModule = "dotenv";
	const { config } = (await import(dotenvModule)) as { config: (o: { path: string }) => unknown };
	config({ path: ".env.local" });
	const env = process.env;
	// --account is this file's own flag: taken out before the rest is parsed.
	const given = process.argv.slice(2);
	const account = accountFlag(given);
	const args = parseRebuildArgs(given.filter((a, i) => a !== "--account" && given[i - 1] !== "--account"));
	const log = (line: string) => console.log(line);

	if (args.mode === "proof") {
		const stamp = stampNow();
		const dir = args.dir ?? join(".tmp", `rebuild-proof-${stamp}`);
		mkdirSync(dir, { recursive: true });
		useTrialAccount(given, log);
		const summary = await runProof({ files: args.files, dir, env, log, stamp });
		writeFileSync(join(dir, "proof.json"), `${JSON.stringify(summary, null, 1)}\n`);
		log(JSON.stringify(summary, null, 1));
		log(`${summary.ok ? "PROOF OK" : "PROOF FAILED"}; summary in ${join(dir, "proof.json")}`);
		return summary.ok ? 0 : 1;
	}

	if (args.mode === "delete-trial") {
		useTrialAccount(given, log);
		const deleted = await deleteTrialNamespaces(trialNamespaces(args.prefix), { env });
		log(`deleted ${deleted.length} namespace(s)${deleted.length ? `: ${deleted.join(", ")}` : ""}`);
		return 0;
	}

	const write = args.mode === "rebuild";
	const org = args.production ? (await checkOrganization({ env })).org : "unknown";
	const target: RebuildTarget = rebuildTarget({ write, production: args.production, into: args.into, org, stamp: stampNow() });
	log(`${write ? "rebuilding into" : "verifying against"} the ${target.kind} namespaces${target.prefix ? ` ${target.prefix}-*` : ""}`);
	// The live namespaces: every account that holds the file, unless one is named. Trial namespaces: one account.
	const live = target.kind !== "trial";
	let holders: SupabaseClient | null = null;
	if (!live) useTrialAccount(given, log);
	else if (account) useAccountOf(account, log);
	else {
		const url = (env.PUBLIC_SUPABASE_URL ?? "").trim();
		const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
		if (!url || !key) throw new Error("PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed to read who holds each file (.env.local), or name one account with --account <user id>");
		holders = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
		log("each file in every account that holds it");
	}
	const storage: BundleStorage = args.fromDir ? dirBundleStorage(args.fromDir) : await defaultBundleStorage(env);
	const ids = args.ids === "all" ? await listBundleIds({ storage }) : args.ids;
	log(`${ids.length} bundle(s)`);

	let failed = 0;
	let unheld = 0;
	let records = 0;
	let vectorRows = 0;
	const started = Date.now();
	for (const id of ids) {
		try {
			const bundle = await readFileBundle(id, { storage });
			if (!bundle) {
				failed += 1;
				log(`${id}: no bundle`);
				continue;
			}
			if (!bundle.current) {
				failed += 1;
				log(`${id}: its records are in older shapes (${JSON.stringify(bundle.manifest.shapes)}); convert them before a rebuild`);
				continue;
			}
			const one = async (accountKey: string | null) => {
			const where = accountKey ? ` [a${accountKey.slice(0, 8)}…]` : "";
			if (write) {
				const r = await rebuildFile(bundle, target.namespaces, { env });
				records += r.records;
				const rows = Object.values(r.vectors).reduce((s, n) => s + (n ?? 0), 0);
				vectorRows += rows;
				log(`${id}${where}: ${r.records} records (${r.written} written), ${rows} vector rows, ${r.requests} requests, ${r.ms} ms`);
			} else {
				const v = await verifyFile(bundle, target.namespaces, { env });
				records += v.text.expected;
				if (!v.ok) failed += 1;
				const vec = Object.entries(v.vectors)
					.filter(([, c]) => c && (c.missing.length || c.changed.length || c.extra.length))
					.map(([n, c]) => `${n} missing ${c?.missing.length} changed ${c?.changed.length} extra ${c?.extra.length}`);
				log(
					`${id}${where}: ${v.ok ? "same" : "DIFFERS"}; text ${v.text.same}/${v.text.expected} same, missing ${v.text.missing.length}, changed ${v.text.changed.length}, extra ${v.text.extra.length}${vec.length ? `; ${vec.join("; ")}` : ""}`,
				);
				for (const id2 of [...v.text.missing.slice(0, 3), ...v.text.changed.slice(0, 3)]) log(`  ${id2}`);
			}
			};
			if (!holders) await one(null);
			else if ((await inHoldersOf(holders, id, one)) === 0) {
				unheld += 1;
				log(`${id}: no account holds this file; passed over`);
			}
		} catch (e) {
			failed += 1;
			log(`${id}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	if (unheld) log(`${unheld} file(s) held by no account were passed over: their records are written when someone makes them searchable`);
	log(`${ids.length - failed - unheld}/${ids.length} ${write ? "rebuilt" : "the same"}; ${records} records${write ? `, ${vectorRows} vector rows` : ""}; ${Math.round((Date.now() - started) / 1000)} s`);
	if (write && target.kind === "trial") log(`check it: --verify --into ${target.prefix} ...; remove it: --delete-trial ${target.prefix}`);
	return failed ? 1 : 0;
}

if (/(^|[\\/])rebuild-source-store\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
	main().then(
		(code) => process.exit(code),
		(e) => {
			console.error(e instanceof ArgsError ? `usage: ${e.message}` : e instanceof Error ? e.message : String(e));
			process.exit(e instanceof ArgsError ? 2 : 1);
		},
	);
}
