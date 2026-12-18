/**
 * Put a plugin file in this site's plugin directory, approved.
 * Run it after reading the plugin's code and manifest yourself.
 * The owner page's Plugins section (/workspace/settings/site) and
 * /plugins/submit do the same from a browser; this is for a terminal.
 *
 *   pnpm exec dotenv -e .env.local -- tsx scripts/plugins/publish.ts <file.aeplugin> [--unlisted] [--dry-run]
 *
 * The file is checked as the desktop app checks it (manifest, package
 * limits), its sha256 taken, the file put in the private `plugins` bucket and
 * the plugin and version rows written. A version already approved with a
 * different file is refused: a new file needs a new version number.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { inspectPluginPackage } from "../../lib/desktop/node/plugin-package";
import { pluginStoragePath } from "../../lib/site/plugin-directory";
import { PLUGINS_BUCKET } from "../../lib/site/plugin-directory-server";
import { supabaseBucket } from "../../lib/storage/account/supabase-files";
import { getServiceSupabase } from "../../lib/supabase/service";

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const file = args.find((a) => !a.startsWith("--"));
	const unlisted = args.includes("--unlisted");
	const dryRun = args.includes("--dry-run");
	if (!file) throw new Error("Usage: tsx scripts/plugins/publish.ts <file.aeplugin> [--unlisted] [--dry-run]");

	const bytes = await readFile(file);
	const inspected = await inspectPluginPackage(bytes);
	if (!inspected.ok) throw new Error(`Not published: ${inspected.error}`);
	const { manifest } = inspected;
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const path = pluginStoragePath(manifest.id, manifest.version, sha256);
	console.log(`${manifest.name} (${manifest.id}) ${manifest.version} by ${manifest.author}`);
	console.log(`sha256 ${sha256}, ${bytes.length} bytes`);
	console.log(`permissions: ${manifest.permissions.join(", ") || "none"}`);
	if (dryRun) return;

	const db = getServiceSupabase();
	const { data: existing, error: readErr } = await db.from("site_plugin_versions").select("sha256, review").eq("plugin_id", manifest.id).eq("version", manifest.version).maybeSingle();
	if (readErr) throw new Error(readErr.message);
	if (existing && existing.sha256 !== sha256) {
		throw new Error(`Version ${manifest.version} is already in the directory with another file. Raise the version in plugin.json.`);
	}

	await supabaseBucket(PLUGINS_BUCKET, db).upload(path, bytes, { contentType: "application/zip", upsert: true });

	const now = new Date().toISOString();
	const plugin = await db.from("site_plugins").upsert(
		{ id: manifest.id, name: manifest.name, author: manifest.author, description: manifest.description ?? "", status: unlisted ? "unlisted" : "listed", status_reason: null, updated_at: now },
		{ onConflict: "id" },
	);
	if (plugin.error) throw new Error(`plugin row: ${plugin.error.message}`);
	const hosts = manifest.permissions.filter((p) => p.startsWith("network:")).map((p) => p.slice("network:".length));
	const version = await db.from("site_plugin_versions").upsert(
		{
			plugin_id: manifest.id,
			version: manifest.version,
			sha256,
			size_bytes: bytes.length,
			storage_path: path,
			permissions: manifest.permissions,
			hosts,
			api_version: manifest.apiVersion,
			manifest,
			files: inspected.files,
			content_hash: inspected.hash,
			review: "approved",
			review_notes: "Reviewed by hand (scripts/plugins/publish.ts).",
			reviewed_at: now,
		},
		{ onConflict: "plugin_id,version" },
	);
	if (version.error) throw new Error(`version row: ${version.error.message}`);
	console.log(`Published ${manifest.id} ${manifest.version} (${unlisted ? "unlisted" : "listed"}).`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
