/**
 * Remove what the source store (turbopuffer) and the vision tables hold of
 * every file an account indexed: look windows, face and appearance vectors,
 * people, and the index, detection, window and match rows. Run it BEFORE an
 * account's rows are deleted: the index rows are the only map from an
 * account to its records in the store.
 *
 * Lists what it would remove unless --apply is given. --providers limits it.
 * It uses the turbopuffer key in .env.local, which must be
 * the key of the store production writes to.
 *
 *   pnpm exec tsx scripts/forget-user-vision.ts --user <user id>
 *   pnpm exec tsx scripts/forget-user-vision.ts --user <user id> --providers SharedStorage,IncludedStorage,avatar,object --apply
 */
import { config } from "dotenv";

config({ path: ".env.local" });

import { createClient } from "@supabase/supabase-js";
import { forgetUserFiles, userIndexedFiles } from "../lib/source/store/forget";
import { countLookWindows } from "../lib/source/store/look";
import { countDetections } from "../lib/source/store/people";
import { sourceStoreReady } from "../lib/source/store/turbopuffer";
import { useAccountOf } from "./store-account";

const arg = (name: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? (process.argv[i + 1] ?? "") : "";
};

async function main() {
	const userId = arg("user");
	if (!userId) throw new Error("--user <user id> is required");
	const providers = arg("providers")
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	const apply = process.argv.includes("--apply");
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) throw new Error("Supabase is not configured in .env.local");
	if (!sourceStoreReady()) throw new Error("TURBOPUFFER_API_KEY is not set in .env.local; nothing would be removed from the store");
	const supabase = createClient(url, key);
	// Their own part of the store: a file they hold with others stays in the others' accounts.
	useAccountOf(userId);

	const files = (await userIndexedFiles(supabase, userId)).filter((f) => !providers.length || providers.includes(f.provider));
	const byProvider = new Map<string, number>();
	for (const f of files) byProvider.set(f.provider, (byProvider.get(f.provider) ?? 0) + 1);
	console.log(`${files.length} indexed files:`, Object.fromEntries(byProvider));

	// A sample shows whether this key reaches the store that holds the records.
	let held = 0;
	for (const f of files.slice(0, 5)) {
		held += (await countDetections("face", f)) + (await countDetections("appearance", f)) + (await countLookWindows(f.provider, f.fileId));
	}
	console.log(`store records under the first ${Math.min(5, files.length)} files: ${held}`);

	if (!apply) {
		console.log("Nothing removed. Add --apply to remove them.");
		return;
	}
	const gone = await forgetUserFiles(supabase, userId, providers.length ? { providers } : {});
	console.log(`removed ${gone.length} files from the store and the vision tables`);
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
