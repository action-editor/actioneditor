/**
 * The list of campaigns that pay for clips (lib/business/campaigns.ts), made from their public pages and
 * loaded into a site. Somebody runs it by hand on a computer of their own: no server of a site reads a page.
 *
 *   pnpm exec tsx scripts/campaigns.ts read <file.json>           reads every campaign's page, slowly, into the file
 *   pnpm exec tsx scripts/campaigns.ts load <file.json> [--yes]   says what it would load; --yes loads it into the
 *                                                                 database .env.local points at
 *
 * Loading again updates the campaigns that are there; one the file does not name takes no more posts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { config } from "dotenv";
import { CAMPAIGN_LIST, campaignPages, readCampaignPage } from "../integrations/content-rewards";
import type { CampaignRow } from "../lib/business/clip-campaign";
import { devSiteConfig } from "../lib/dev-site/local";

config({ path: ".env.local", quiet: true });

/** Pages asked for at once, and the pause after each: a reader, not a load. */
const LANES = 2;
const PAUSE_MS = 400;

async function page(url: string): Promise<string> {
	const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; campaign-list-reader/1.0)" }, signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`${res.status} for ${url}`);
	return res.text();
}

async function read(file: string): Promise<void> {
	const waiting = campaignPages(await page(CAMPAIGN_LIST));
	const all = waiting.length;
	if (!all) throw new Error("The list names no campaign: its address or its form has changed (integrations/content-rewards).");
	const rows: CampaignRow[] = [];
	const unread: string[] = [];
	const lane = async () => {
		for (let url = waiting.shift(); url; url = waiting.shift()) {
			const row = await page(url).then((html) => readCampaignPage(html, url as string, new Date().toISOString())).catch(() => null);
			if (row) rows.push(row);
			else unread.push(url);
			process.stdout.write(`\r${rows.length + unread.length} of ${all}`);
			await new Promise((done) => setTimeout(done, PAUSE_MS));
		}
	};
	await Promise.all(Array.from({ length: LANES }, lane));
	writeFileSync(file, JSON.stringify(rows));
	console.log(`\n${rows.length} campaigns in ${file}${unread.length ? `; ${unread.length} pages told of none, the first ${unread[0]}` : ""}`);
}

async function load(file: string, yes: boolean): Promise<void> {
	const rows = JSON.parse(readFileSync(file, "utf8")) as CampaignRow[];
	if (!Array.isArray(rows) || !rows.length) throw new Error("The file holds no campaign.");
	const from = rows.reduce((first, r) => (r.read_at < first ? r.read_at : first), rows[0].read_at);
	console.log(`${rows.length} campaigns, ${rows.filter((r) => r.open).length} of them taking posts, read from ${from} on`);
	if (!yes) return;
	const site = devSiteConfig({ ...process.env, NODE_ENV: "development" });
	if (site && "error" in site) throw new Error(site.error);
	const base = site ? `${site.site}/api/dev-site/gateway/rest/v1` : `${process.env.SUPABASE_URL ?? process.env.PUBLIC_SUPABASE_URL}/rest/v1`;
	const key = site ? site.key : process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!key) throw new Error("Set AE_DEV_SITE_KEY, or SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, in .env.local.");
	console.log(`Loading into ${new URL(base).host}`);
	const write = async (path: string, method: string, body: unknown, prefer: string) => {
		const res = await fetch(`${base}/${path}`, { method, headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: prefer }, body: JSON.stringify(body) });
		if (!res.ok) throw new Error(`Stopped: ${res.status} ${(await res.text()).slice(0, 200)}`);
	};
	const size = 200;
	for (let i = 0; i < rows.length; i += size) {
		await write("clip_campaigns?on_conflict=url", "POST", rows.slice(i, i + size), "resolution=merge-duplicates,return=minimal");
		process.stdout.write(`\r${Math.min(i + size, rows.length)} of ${rows.length}`);
	}
	// What this list does not name has ended, as far as its own site says.
	await write(`clip_campaigns?read_at=lt.${encodeURIComponent(from)}&open=is.true`, "PATCH", { open: false }, "return=minimal");
	console.log(" loaded");
}

const [what, file] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const run = what === "read" && file ? read(file) : what === "load" && file ? load(file, process.argv.includes("--yes")) : Promise.reject(new Error("pnpm exec tsx scripts/campaigns.ts read <file.json>, or load <file.json> [--yes]"));
run.catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exitCode = 1;
});
