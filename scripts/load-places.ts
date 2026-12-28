/**
 * Loads countries, US states and cities into the `places` table from a tab-separated file with the
 * columns city, state, state_abbr, country, population, latitude, longitude. Says what it would load; `--yes` loads it
 * into the database .env.local points at. Running it again updates the same rows.
 *
 *   pnpm exec tsx scripts/load-places.ts <file.tsv> [--yes]
 */
import { readFileSync } from "node:fs";
import { config } from "dotenv";
import { placeRows } from "../lib/business/place-rows";
import { devSiteConfig } from "../lib/dev-site/local";

config({ path: ".env.local", quiet: true });

async function main(): Promise<void> {
	const file = process.argv.slice(2).find((a) => !a.startsWith("--"));
	if (!file) throw new Error("Name the file: pnpm exec tsx scripts/load-places.ts <file.tsv> [--yes]");
	const rows = placeRows(readFileSync(file, "utf8"));
	const of = (kind: number) => rows.filter((r) => r.kind === kind).length;
	console.log(`${of(0)} countries, ${of(1)} states and ${of(2)} cities`);
	if (!process.argv.includes("--yes")) return;
	const site = devSiteConfig({ ...process.env, NODE_ENV: "development" });
	if (site && "error" in site) throw new Error(site.error);
	const base = site ? `${site.site}/api/dev-site/gateway/rest/v1` : `${process.env.SUPABASE_URL ?? process.env.PUBLIC_SUPABASE_URL}/rest/v1`;
	const key = site ? site.key : process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!key) throw new Error("Set AE_DEV_SITE_KEY, or SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, in .env.local.");
	console.log(`Loading into ${new URL(base).host}`);
	const size = 2000;
	for (let i = 0; i < rows.length; i += size) {
		const res = await fetch(`${base}/places?on_conflict=id`, {
			method: "POST",
			headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
			body: JSON.stringify(rows.slice(i, i + size)),
		});
		if (!res.ok) throw new Error(`Stopped at row ${i}: ${res.status} ${(await res.text()).slice(0, 200)}`);
		process.stdout.write(`\r${Math.min(i + size, rows.length)} of ${rows.length}`);
	}
	console.log(" loaded");
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exitCode = 1;
});
