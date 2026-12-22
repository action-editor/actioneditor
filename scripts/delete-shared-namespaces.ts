/**
 * scripts/delete-shared-namespaces.ts — remove the old shared namespaces of
 * the search store (source-text-v1, source-card-v2, source-look-clip-v1, ...),
 * which nothing reads since every account got namespaces of its own and
 * which are still billed for what they keep.
 *
 *   pnpm exec tsx scripts/delete-shared-namespaces.ts
 *       List them with their sizes. Deletes nothing.
 *   pnpm exec tsx scripts/delete-shared-namespaces.ts --yes
 *       Delete them in an organization that is not production's.
 *   pnpm exec tsx scripts/delete-shared-namespaces.ts --yes --production
 *       Delete them in production's organization. The organization is marked
 *       as production's first (scripts/store-baselines/org-guard.ts), because
 *       the guard told production by the rows these namespaces hold; with the
 *       marker unwritten nothing is deleted.
 *
 * A delete cannot be undone: the records are gone, and a file is searchable
 * again only when someone indexes it. An account's own namespaces
 * (a<24 hex>-...) are never touched. The key is TURBOPUFFER_API_KEY from
 * .env.local (a local key is usually a test store's, not production's).
 * Never prints a key.
 */

import { checkOrganization, listNamespaces, namespaceSize, PRODUCTION_MARKER } from "./store-baselines/org-guard";
import { deleteNamespace, markProduction, sharedNamespacesOf } from "./store-baselines/shared-namespaces";

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface SharedDeleteRun {
	org: "dev" | "production" | "unknown";
	found: Array<{ name: string; rows: number | null; bytes: number | null }>;
	deleted: string[];
	marked: boolean;
	/** Why nothing was deleted, when asked to. */
	refused: string | null;
}

export async function run(args: { yes: boolean; production: boolean }, io: { env?: Env; fetch?: Fetch; log?: (line: string) => void } = {}): Promise<SharedDeleteRun> {
	const log = io.log ?? console.log;
	const out: SharedDeleteRun = { org: "unknown", found: [], deleted: [], marked: false, refused: null };
	const { names, why } = await listNamespaces(io);
	if (why) throw new Error(why);
	const check = await checkOrganization(io);
	out.org = check.org;
	log(`organization: ${check.org} (${check.why})`);
	for (const name of sharedNamespacesOf(names)) {
		const size = await namespaceSize(name, io);
		out.found.push({ name, rows: size?.rows ?? null, bytes: size?.bytes ?? null });
		log(`  ${name}: ${size ? `${size.rows} rows, ${(size.bytes / 1e6).toFixed(1)} MB` : "size not read"}`);
	}
	if (!out.found.length) {
		log("no old shared namespace is left");
		return out;
	}
	if (!args.yes) {
		log(`${out.found.length} old shared namespace(s). Nothing deleted: pass --yes${check.org === "dev" ? "" : " --production"} to delete them.`);
		return out;
	}
	if (check.org === "unknown") out.refused = "the organization could not be told apart, so nothing is deleted";
	else if (check.org === "production" && !args.production) out.refused = "this key's organization is production's: pass --production too";
	else if (check.org === "dev" && args.production) out.refused = "--production was passed and this key's organization is not production's";
	if (out.refused) {
		log(`refused: ${out.refused}`);
		return out;
	}
	if (check.org === "production" && !names.includes(PRODUCTION_MARKER)) {
		await markProduction(io);
		const after = await listNamespaces(io);
		if (after.why || !after.names.includes(PRODUCTION_MARKER)) {
			out.refused = `${PRODUCTION_MARKER} is not listed after writing it, so nothing is deleted`;
			log(`refused: ${out.refused}`);
			return out;
		}
		out.marked = true;
		log(`marked: ${PRODUCTION_MARKER}`);
	}
	for (const { name } of out.found) {
		if (await deleteNamespace(name, io)) {
			out.deleted.push(name);
			log(`deleted ${name}`);
		} else log(`${name}: already gone`);
	}
	return out;
}

if (/(^|[\\/])delete-shared-namespaces\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
	const argv = process.argv.slice(2);
	const unknown = argv.filter((a) => a !== "--yes" && a !== "--production");
	if (unknown.length) {
		console.error(`unknown argument(s): ${unknown.join(" ")}`);
		process.exit(2);
	}
	// Named through a variable: a test imports this file, and dotenv is only
	// installed beside the dev tools, so it is loaded only when the script runs.
	const dotenvModule = "dotenv";
	(import(dotenvModule) as Promise<{ config: (o: { path: string }) => unknown }>)
		.then(({ config }) => {
			config({ path: ".env.local" });
			return run({ yes: argv.includes("--yes"), production: argv.includes("--production") });
		})
		.then((r) => process.exit(r.refused ? 1 : 0))
		.catch((e) => {
			console.error(e instanceof Error ? e.message : String(e));
			process.exit(1);
		});
}
