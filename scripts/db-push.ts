/**
 * `pnpm db:push` / `pnpm db:migrate`.
 *
 * With AE_DEV_SITE and AE_DEV_SITE_KEY in .env.local (local development
 * against a hosted site, docs/local-development.md): runs the migrations in
 * supabase/migrations that the site's database has not run, through the
 * site's gateway (lib/dev-site/database.ts). It lists them and asks first.
 *
 *   pnpm db:push              list what is due, ask, run
 *   pnpm db:push --dry-run    list what is due
 *   pnpm db:push --yes        run without asking
 *
 * Without them: `supabase db push`, as before, with the same arguments.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pendingOnSite, runOnSite, SiteDatabaseError } from "../lib/dev-site/database";
import { devSiteConfig } from "../lib/dev-site/local";
import { upgradesFromFiles } from "../lib/setup/upgrades";

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const config = devSiteConfig({ ...process.env, NODE_ENV: "development" });
	if (!config) {
		return spawnSync("supabase", ["db", "push", ...args], { stdio: "inherit" }).status ?? 1;
	}
	if ("error" in config) {
		console.error(config.error);
		return 1;
	}
	const dir = join(import.meta.dirname, "..", "supabase", "migrations");
	const files: Record<string, string> = {};
	for (const name of readdirSync(dir)) {
		if (name.endsWith(".sql")) files[name] = readFileSync(join(dir, name), "utf8");
	}
	const target = { site: config.site, key: config.key };
	const due = await pendingOnSite(target, upgradesFromFiles(files));
	if (due.length === 0) {
		console.log(`${config.site}: the database is up to date.`);
		return 0;
	}
	console.log(`${config.site}: ${due.length} update${due.length === 1 ? "" : "s"} due:`);
	for (const u of due) console.log(`  ${u.version}_${u.name}`);
	if (args.includes("--dry-run")) return 0;
	if (!args.includes("--yes")) {
		if (!process.stdin.isTTY) {
			console.error("Not run: pass --yes to run them without being asked.");
			return 1;
		}
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		const answer = await rl.question(`Run ${due.length === 1 ? "it" : "them"} on ${config.site}'s live database? [y/N] `);
		rl.close();
		if (!/^y(es)?$/i.test(answer.trim())) return 1;
	}
	for (const u of due) {
		process.stdout.write(`  ${u.version}_${u.name} ... `);
		await runOnSite(target, u);
		console.log("done");
	}
	return 0;
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(err instanceof SiteDatabaseError ? `\n${err.message}` : err);
		process.exit(1);
	},
);
