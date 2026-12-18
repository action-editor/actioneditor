/**
 * Database updates from the owner's own computer to a hosted site
 * (docs/local-development.md, `pnpm db:push`). A hosted site hands out no
 * database connection, so the Supabase CLI cannot reach it. The migrations in
 * supabase/migrations go the way /admin → Database sends them
 * (lib/setup/upgrades.ts): each one through public.ae_setup_exec, in one
 * transaction with the row that records it in public.ae_schema_versions,
 * here by way of the site's gateway (lib/dev-site/gateway.ts) and a local
 * development key.
 *
 * The site refuses unless its owner ticked "Let that key update the
 * database" as well (`localDevelopmentDatabase` in site_settings): it lets
 * SQL that the published site does not ship run on its database.
 */

import { GATEWAY_PATH } from "@/lib/dev-site/gateway";
import { ALREADY_APPLIED, pendingUpgrades, type Upgrade, upgradeBatch, VERSIONS_TABLE } from "@/lib/setup/upgrades";

/** The error code the gateway answers with while database updates are off. */
export const DATABASE_UPDATES_OFF = "dev_database_off";

export type SiteDatabaseTarget = { site: string; key: string; fetchImpl?: typeof fetch };

export class SiteDatabaseError extends Error {}

type Answer = { status: number; body: { code?: string; message?: string; error?: string; details?: string; hint?: string } | unknown[] | null };

async function call(target: SiteDatabaseTarget, path: string, init: RequestInit = {}): Promise<Answer> {
	const res = await (target.fetchImpl ?? fetch)(`${target.site}${GATEWAY_PATH}/${path}`, {
		...init,
		headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) },
	});
	const text = await res.text();
	let body: Answer["body"] = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = { message: text.slice(0, 300) };
	}
	return { status: res.status, body };
}

const field = (a: Answer, name: "code" | "message" | "error" | "details" | "hint"): string | undefined =>
	a.body && !Array.isArray(a.body) ? a.body[name] : undefined;

/** What the gateway itself says no with, as words for the person running the command. Null: the answer is the database's. */
function refusal(a: Answer, site: string): string | null {
	const code = field(a, "code");
	if (a.status === 401 && code?.startsWith("dev_key_")) return field(a, "error") ?? "The site did not accept AE_DEV_SITE_KEY.";
	if (a.status === 403 && code === DATABASE_UPDATES_OFF) {
		return `${site} does not let a local development key update its database. Tick "Let that key update the database" in /admin → Site → Local development, and save.`;
	}
	// The gateway's own 404 has no database error code.
	if (a.status === 404 && !code) return `${site} has local development switched off, or does not have it yet (/admin → Site → Local development).`;
	return null;
}

/** The updates the site's database has not run, oldest first. */
export async function pendingOnSite(target: SiteDatabaseTarget, available: readonly Upgrade[]): Promise<Upgrade[]> {
	const a = await call(target, `rest/v1/${VERSIONS_TABLE}?select=version,baseline`);
	const no = refusal(a, target.site);
	if (no) throw new SiteDatabaseError(no);
	if (a.status === 200 && Array.isArray(a.body)) return pendingUpgrades(available, a.body as { version: string; baseline: boolean }[]);
	// No table yet: an install from before updates existed, at the floor.
	if (a.status === 404) return pendingUpgrades(available, null);
	throw new SiteDatabaseError(`Could not read ${VERSIONS_TABLE} on ${target.site}: ${field(a, "message") ?? `HTTP ${a.status}`}`);
}

/** Run one update. One transaction: a failure leaves nothing behind. */
export async function runOnSite(target: SiteDatabaseTarget, upgrade: Upgrade): Promise<void> {
	const a = await call(target, "rest/v1/rpc/ae_setup_exec", { method: "POST", body: JSON.stringify({ batch: upgradeBatch(upgrade) }) });
	if (a.status >= 200 && a.status < 300) return;
	const no = refusal(a, target.site);
	if (no) throw new SiteDatabaseError(no);
	const message = field(a, "message") ?? `HTTP ${a.status}`;
	if (message.includes(ALREADY_APPLIED)) return;
	if (a.status === 404) throw new SiteDatabaseError(`${target.site} has no setup function (public.ae_setup_exec). Finish /admin → Database on the site first.`);
	const more = [field(a, "details"), field(a, "hint")].filter(Boolean).join(" ");
	throw new SiteDatabaseError(`Update ${upgrade.version}_${upgrade.name} failed, and nothing of it was kept: ${message}${more ? ` (${more})` : ""}`);
}
