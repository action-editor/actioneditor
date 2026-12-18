import { createFileRoute } from "@tanstack/react-router";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SETUP_FUNCTION_SQL, sqlBatches } from "@/lib/setup/sql-batches";
import { checkSetupAccess } from "@/lib/admin/session";
import {
	pendingUpgrades,
	schemaBaseline,
	ALREADY_APPLIED,
	type Upgrade,
	UPGRADE_FLOOR,
	upgradeBatch,
	upgradesFromFiles,
	VERSIONS_TABLE,
	versionsTableSql,
} from "@/lib/setup/upgrades";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import schemaSql from "@/supabase/schema.sql?raw";

/**
 * Setup step for an install on HighLevel AI Studio (docs/self-host-ai-studio.md):
 * puts the app's database (supabase/schema.sql) into the install's own Cloud
 * project, which AI Studio does not do from files in the repository.
 *
 *   GET                 state: { state: "ready" | "needs-function" | "done", batches, done, setupFunctionSql,
 *                       upgrades: { pending: [{version, name}], needsFunction } }
 *   POST {batch: n}     run batch n (in order: n must equal the number done)
 *   POST {upgrade: v}   run the update with version v (in order: v must be the oldest due)
 *
 * Both need `x-setup-token` equal to the SETUP_TOKEN secret, of at least 32
 * characters (lib/setup/setup-token.ts: a shorter one counts as not set; wrong
 * tokens are limited per address; a caller without the token cannot tell
 * whether one is set). The batches are
 * this version's schema.sql only; nothing a caller sends is run as SQL. They
 * run through public.ae_setup_exec, which the owner asks AI Studio's assistant
 * to create once (SETUP_FUNCTION_SQL, callable only with Cloud's server key).
 * It stays, so later updates need no assistant: they are the migrations the
 * export ships as supabase/upgrades/*.sql (lib/setup/upgrades.ts), again only
 * this version's files. Progress is kept in the private bucket `setup` so an
 * interrupted run carries on where it stopped.
 */

const BATCHES = sqlBatches(schemaSql);
const PROGRESS_BUCKET = "setup";
const PROGRESS_FILE = "database.json";
const UPGRADES: Upgrade[] = upgradesFromFiles(
	import.meta.glob<string>("/supabase/upgrades/*.sql", { query: "?raw", import: "default", eager: true }),
);
/** After the last batch: the record of what this database holds, which updates start from. */
const FINISH = `${versionsTableSql(schemaBaseline(schemaSql) ?? UPGRADE_FLOOR)}\nnotify pgrst, 'reload schema';`;

type Progress = { schema: string; done: number };

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

async function fingerprint(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)]
		.slice(0, 12)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

async function open(request: Request): Promise<SupabaseClient | Response> {
	const refused = await checkSetupAccess(request);
	if (refused) return json(refused.body, refused.status);
	const url = process.env.SUPABASE_URL;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) return json({ error: "Turn on Cloud for this project first." }, 503);
	return createClient(url, key, { auth: { persistSession: false } });
}

async function readProgress(client: SupabaseClient, schema: string): Promise<number> {
	try {
		const bytes = await supabaseBucket(PROGRESS_BUCKET, client).read(PROGRESS_FILE);
		if (!bytes) return 0;
		const p = JSON.parse(new TextDecoder().decode(bytes)) as Progress;
		return p.schema === schema ? p.done : 0;
	} catch {
		return 0;
	}
}

async function writeProgress(client: SupabaseClient, progress: Progress): Promise<string | null> {
	await client.storage.createBucket(PROGRESS_BUCKET, { public: false }).catch(() => {});
	try {
		await supabaseBucket(PROGRESS_BUCKET, client).upload(PROGRESS_FILE, new Blob([JSON.stringify(progress)]), {
			contentType: "application/json",
			upsert: true,
		});
		return null;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

/** Whether the app's tables are already there (an install set up some other way). */
async function hasAppTables(client: SupabaseClient): Promise<boolean> {
	const { error } = await client.from("users").select("id", { head: true, count: "exact" }).limit(1);
	return !error;
}

/** Whether public.ae_setup_exec exists and Cloud's key may call it. */
async function hasSetupFunction(client: SupabaseClient): Promise<boolean> {
	const { error } = await client.rpc("ae_setup_exec", { batch: "select 1" });
	return !error;
}

async function state(client: SupabaseClient) {
	const schema = await fingerprint(schemaSql);
	const done = await readProgress(client, schema);
	const base = { batches: BATCHES.length, done, setupFunctionSql: SETUP_FUNCTION_SQL };
	if (done >= BATCHES.length) return { ...base, schema, state: "done" as const };
	if (done === 0 && (await hasAppTables(client))) {
		return { ...base, schema, state: "done" as const, note: "The app's tables are already in this database." };
	}
	if (!(await hasSetupFunction(client))) return { ...base, schema, state: "needs-function" as const };
	return { ...base, schema, state: "ready" as const };
}

/** The updates due on a set-up database, and whether the setup function is there to run them. */
async function upgrades(client: SupabaseClient) {
	if (!UPGRADES.length) return { due: [] as Upgrade[], needsFunction: false };
	const { data, error } = await client.from(VERSIONS_TABLE).select("version, baseline");
	// No table yet: an install from before updates existed, at the floor.
	const due = pendingUpgrades(UPGRADES, error ? null : (data as { version: string; baseline: boolean }[]));
	return { due, needsFunction: due.length > 0 && !(await hasSetupFunction(client)) };
}

function upgradeSummary(u: { due: Upgrade[]; needsFunction: boolean }) {
	return { pending: u.due.map(({ version, name }) => ({ version, name })), needsFunction: u.needsFunction };
}

export const Route = createFileRoute("/api/setup/database")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const client = await open(request);
				if (client instanceof Response) return client;
				const { schema: _schema, ...rest } = await state(client);
				if (rest.state !== "done") return json(rest);
				return json({ ...rest, upgrades: upgradeSummary(await upgrades(client)) });
			},
			POST: async ({ request }) => {
				const client = await open(request);
				if (client instanceof Response) return client;
				const body = (await request.json().catch(() => null)) as { batch?: unknown; upgrade?: unknown } | null;
				if (typeof body?.upgrade === "string") {
					const s = await state(client);
					if (s.state !== "done") return json({ error: "Set up the database first." }, 409);
					const u = await upgrades(client);
					const next = u.due[0];
					if (!next) return json({ error: "No updates are due.", upgrades: upgradeSummary(u) }, 409);
					if (u.needsFunction) return json({ error: "The setup function is missing.", upgrades: upgradeSummary(u) }, 409);
					if (body.upgrade !== next.version) return json({ error: `Run update ${next.version} next.` }, 409);
					const { error } = await client.rpc("ae_setup_exec", { batch: upgradeBatch(next) });
					if (error && !error.message.includes(ALREADY_APPLIED)) {
						// One transaction: a failed update leaves nothing half done.
						return json({ error: `Update ${next.version}_${next.name} failed: ${error.message}`, details: error.details, hint: error.hint }, 500);
					}
					return json({ upgrades: upgradeSummary(await upgrades(client)) });
				}
				const n = typeof body?.batch === "number" ? body.batch : -1;
				const s = await state(client);
				if (s.state !== "ready") return json({ error: `Nothing to run (${s.state}).`, ...s }, 409);
				if (n !== s.done) return json({ error: `Run batch ${s.done} next.`, done: s.done }, 409);
				const last = n === BATCHES.length - 1;
				const { error } = await client.rpc("ae_setup_exec", { batch: last ? `${BATCHES[n]}\n\n${FINISH}` : BATCHES[n] });
				if (error) {
					// Each batch runs in one transaction, so a failed one leaves nothing half done.
					return json({ error: `Batch ${n + 1} of ${BATCHES.length} failed: ${error.message}`, details: error.details, hint: error.hint }, 500);
				}
				const saveError = await writeProgress(client, { schema: s.schema, done: n + 1 });
				return json({ done: n + 1, batches: BATCHES.length, ...(saveError ? { warning: `Progress not saved: ${saveError}` } : {}) });
			},
		},
	},
});
