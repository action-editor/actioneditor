/**
 * Server reads of the site's plugin directory (supabase/migrations/
 * supabase/schema.sql). Only approved versions of listed (or,
 * for a download, unlisted) plugins are served.
 */

import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { getServiceSupabase } from "@/lib/supabase/service";
import { buildPluginDirectory, type PluginDirectory, type PluginDirectoryRow } from "./plugin-directory";

export const PLUGINS_BUCKET = "plugins";
/** How long a download address lasts: long enough to start it, no longer. */
const DOWNLOAD_SECONDS = 120;

interface VersionRow {
	plugin_id: string;
	version: string;
	api_version: number;
	sha256: string;
	size_bytes: number;
	permissions: unknown;
	storage_path: string;
	reviewed_at: string | null;
}

/** The newest approved version of each plugin, newest by review time. */
async function approvedVersions(ids?: readonly string[]): Promise<Map<string, VersionRow>> {
	let query = getServiceSupabase()
		.from("site_plugin_versions")
		.select("plugin_id, version, api_version, sha256, size_bytes, permissions, storage_path, reviewed_at")
		.eq("review", "approved")
		.order("reviewed_at", { ascending: false });
	if (ids) query = query.in("plugin_id", [...ids]);
	const { data, error } = await query;
	if (error) throw new Error(`plugin versions: ${error.message}`);
	const newest = new Map<string, VersionRow>();
	for (const row of (data ?? []) as VersionRow[]) if (!newest.has(row.plugin_id)) newest.set(row.plugin_id, row);
	return newest;
}

export async function readPluginDirectory(site: { name: string; origin: string }): Promise<PluginDirectory> {
	const { data, error } = await getServiceSupabase().from("site_plugins").select("id, name, author, description, status").eq("status", "listed");
	if (error) throw new Error(`plugins: ${error.message}`);
	const plugins = (data ?? []) as { id: string; name: string; author: string; description: string | null; status: string }[];
	const versions = plugins.length ? await approvedVersions(plugins.map((p) => p.id)) : new Map<string, VersionRow>();
	const rows: PluginDirectoryRow[] = [];
	for (const p of plugins) {
		const v = versions.get(p.id);
		if (v) rows.push({ ...p, version: v.version, api_version: v.api_version, sha256: v.sha256, size_bytes: v.size_bytes, permissions: v.permissions });
	}
	return buildPluginDirectory(site, rows);
}

/**
 * A short-lived address for an approved version's file, with its hash. Null
 * when the plugin is blocked, unknown, or that version is not approved.
 * Without a version, the newest approved one.
 */
export async function pluginDownload(id: string, version: string | null): Promise<{ url: string; sha256: string; version: string } | null> {
	const db = getServiceSupabase();
	const { data: plugin, error } = await db.from("site_plugins").select("status").eq("id", id).maybeSingle();
	if (error) throw new Error(`plugin ${id}: ${error.message}`);
	if (!plugin || plugin.status === "blocked") return null;
	let row: VersionRow | null = null;
	if (version) {
		const { data, error: vErr } = await db
			.from("site_plugin_versions")
			.select("plugin_id, version, api_version, sha256, size_bytes, permissions, storage_path, reviewed_at")
			.eq("plugin_id", id)
			.eq("version", version)
			.eq("review", "approved")
			.maybeSingle();
		if (vErr) throw new Error(`plugin ${id} ${version}: ${vErr.message}`);
		row = (data as VersionRow | null) ?? null;
	} else {
		row = (await approvedVersions([id])).get(id) ?? null;
	}
	if (!row) return null;
	const url = await supabaseBucket(PLUGINS_BUCKET, db).signRead(row.storage_path, DOWNLOAD_SECONDS);
	return { url, sha256: row.sha256, version: row.version };
}
