/**
 * A site's plugin directory as the world sees it: the JSON at `/api/site/plugins`, read
 * by the `/plugins` page, the desktop app's "Browse plugins" and other sites.
 * Only approved versions of listed plugins appear, each fixed by the sha256 of
 * its file.
 *
 * Pure, browser-safe. Server reads are in plugin-directory-server.ts.
 */

import { pluginInstallLink, pluginSha256 } from "../desktop/plugin-link";

export const PLUGIN_DIRECTORY_PATH = "/api/site/plugins";
export const PLUGIN_DIRECTORY_PAGE = "/plugins";
export const PLUGIN_SUBMIT_PAGE = "/plugins/submit";
export const PLUGIN_DIRECTORY_VERSION = 1;
/** The JSON a directory may be, as read by the app. */
export const PLUGIN_DIRECTORY_MAX_BYTES = 1024 * 1024;
export const PLUGIN_DIRECTORY_MAX_ENTRIES = 500;

/** Who may run which plugins while this site holds the open work (D34, lib/desktop/plugin-allow.ts). */
export type { PluginAllowPolicy } from "../desktop/plugin-allow";
/** Who may submit to this directory (stage P2). */
export type PluginSubmissions = "off" | "members" | "anyone";

export interface PluginDirectoryEntry {
	id: string;
	name: string;
	author: string;
	description: string;
	version: string;
	apiVersion: number;
	sha256: string;
	sizeBytes: number;
	/** As the manifest asks: `project.read`, `network:api.example.com`, … */
	permissions: string[];
	/** Where the file is downloaded from. Answers with a redirect to a short-lived address. */
	download: string;
	/** `actioneditor://plugin/install?…`: opens the desktop app on it (lib/desktop/plugin-link.ts). */
	installLink: string;
}

export interface PluginDirectory {
	directoryVersion: number;
	site: { name: string; origin: string };
	plugins: PluginDirectoryEntry[];
}

/** The rows the server reads: one plugin with its newest approved version. */
export interface PluginDirectoryRow {
	id: string;
	name: string;
	author: string;
	description: string | null;
	status: string;
	version: string;
	api_version: number;
	sha256: string;
	size_bytes: number;
	permissions: unknown;
}

export function pluginDownloadPath(id: string, version: string): string {
	return `${PLUGIN_DIRECTORY_PATH}/${encodeURIComponent(id)}/download?version=${encodeURIComponent(version)}`;
}

/** Where a version's file is kept in the site's private `plugins` bucket. */
export function pluginStoragePath(id: string, version: string, sha256: string): string {
	return `${id}/${version}/${sha256}.aeplugin`;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function directoryEntry(origin: string, row: PluginDirectoryRow): PluginDirectoryEntry | null {
	const sha256 = pluginSha256(row.sha256);
	if (!sha256 || row.status !== "listed") return null;
	const download = `${origin}${pluginDownloadPath(row.id, row.version)}`;
	return {
		id: row.id,
		name: row.name,
		author: row.author,
		description: row.description ?? "",
		version: row.version,
		apiVersion: row.api_version,
		sha256,
		sizeBytes: Number(row.size_bytes),
		permissions: strings(row.permissions),
		download,
		installLink: pluginInstallLink({ url: download, sha256, site: origin }),
	};
}

export function buildPluginDirectory(site: { name: string; origin: string }, rows: readonly PluginDirectoryRow[]): PluginDirectory {
	const plugins: PluginDirectoryEntry[] = [];
	for (const row of rows) {
		const entry = directoryEntry(site.origin, row);
		if (entry) plugins.push(entry);
		if (plugins.length >= PLUGIN_DIRECTORY_MAX_ENTRIES) break;
	}
	plugins.sort((a, b) => a.name.localeCompare(b.name));
	return { directoryVersion: PLUGIN_DIRECTORY_VERSION, site, plugins };
}

/**
 * Read a directory fetched from a site, keeping only well-formed entries.
 * Used by the desktop app, which trusts nothing in it but the hash it
 * checks the download against.
 */
export function parsePluginDirectory(text: string, origin: string): { ok: true; directory: PluginDirectory } | { ok: false; error: string } {
	if (text.length > PLUGIN_DIRECTORY_MAX_BYTES) return { ok: false, error: "The plugin directory is too large." };
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return { ok: false, error: "The plugin directory could not be read." };
	}
	const record = data as Partial<PluginDirectory> | null;
	if (!record || typeof record !== "object" || record.directoryVersion !== PLUGIN_DIRECTORY_VERSION || !Array.isArray(record.plugins)) {
		return { ok: false, error: "The plugin directory could not be read." };
	}
	const name = typeof record.site?.name === "string" ? record.site.name.slice(0, 120) : origin;
	const plugins: PluginDirectoryEntry[] = [];
	for (const item of record.plugins.slice(0, PLUGIN_DIRECTORY_MAX_ENTRIES)) {
		const e = item as Partial<PluginDirectoryEntry> | null;
		if (!e || typeof e !== "object") continue;
		const sha256 = pluginSha256(e.sha256);
		if (!sha256 || typeof e.id !== "string" || typeof e.name !== "string" || typeof e.version !== "string" || typeof e.download !== "string") continue;
		let download: URL;
		try {
			download = new URL(e.download);
		} catch {
			continue;
		}
		// A directory hands out its own files only: its entries cannot send the app elsewhere.
		if (download.origin !== origin) continue;
		plugins.push({
			id: e.id.slice(0, 100),
			name: e.name.slice(0, 80),
			author: typeof e.author === "string" ? e.author.slice(0, 80) : "",
			description: typeof e.description === "string" ? e.description.slice(0, 500) : "",
			version: e.version.slice(0, 40),
			apiVersion: typeof e.apiVersion === "number" ? e.apiVersion : 1,
			sha256,
			sizeBytes: typeof e.sizeBytes === "number" && e.sizeBytes > 0 ? e.sizeBytes : 0,
			permissions: strings(e.permissions).slice(0, 50),
			download: download.toString(),
			installLink: pluginInstallLink({ url: download.toString(), sha256, site: origin }),
		});
	}
	return { ok: true, directory: { directoryVersion: PLUGIN_DIRECTORY_VERSION, site: { name, origin }, plugins } };
}
