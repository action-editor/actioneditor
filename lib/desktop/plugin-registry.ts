/**
 * The desktop app's list of plugins, `<userData>/plugins.json`, and every way
 * a row of it may change. The main process (desktop/src/plugins.ts) reads files, shows the
 * prompts and writes the list; what a change does to the list is decided
 * here, where it can be tested (test/plugin-registry.test.ts).
 *
 * The rules, in one place:
 *
 * - A plugin is added switched off, an update included. What was approved
 *   before carries over as grants; the code is new, so the person switches it
 *   on again.
 * - A grant is never more than the manifest asks for, and is stored with the
 *   hash of the files it was given against.
 * - A plugin whose files no longer match that hash is switched off and says
 *   why.
 *
 * Pure: no imports but the manifest's own rules.
 */
import {
	comparePluginVersions,
	isPluginId,
	isPluginPermission,
	isPluginVersion,
	type PluginManifest,
	type PluginPermission,
	permissionsKept,
	shortPluginId,
} from "./plugin-manifest";
import { pluginStatusFill } from "./plugin-status-text";

export const PLUGIN_REGISTRY_VERSION = 1;

/**
 * A package the user picked and the app unpacked, a developer's folder used
 * where it is, or a tool server the user added by its address: the app wrote
 * its `plugin.json` itself (lib/desktop/tool-server-entry.ts), and it is kept
 * like a package.
 */
export type PluginRowSource = "package" | "folder" | "tool-server";

/**
 * Where a package came from when it was downloaded rather than picked: the
 * address, the site whose directory listed it (only when the address is on
 * that site), and the sha256 the download was checked against (D38).
 */
export interface PluginRowOrigin {
	url: string;
	site: string | null;
	sha256: string | null;
}

/** One row of `<userData>/plugins.json`. */
export interface PluginRow {
	id: string;
	version: string;
	source: PluginRowSource;
	/** Where the plugin's files are: `<userData>/plugins/<id>/<version>` for a package, the developer's folder otherwise. */
	dir: string;
	/** SHA-256 the grants were given against: every file, or the manifest alone for a developer folder. */
	hash: string;
	enabled: boolean;
	/** The permissions the user approved. Never more than the manifest asks for. */
	grants: PluginPermission[];
	/** Why the app switched it off or could not use it, in a sentence; null when there is nothing to say. */
	lastError: string | null;
	/** ISO time. */
	installedAt: string;
	/** Set when the package was downloaded from a link or a directory; absent for a file the person picked. */
	origin?: PluginRowOrigin;
}

export type RegistryChange = { ok: true; rows: PluginRow[]; row: PluginRow } | { ok: false; error: string };

const HASH = /^[0-9a-f]{64}$/;

function asRow(value: unknown): PluginRow | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (!isPluginId(v.id) || !isPluginVersion(v.version)) return null;
	if (v.source !== "package" && v.source !== "folder" && v.source !== "tool-server") return null;
	if (typeof v.dir !== "string" || v.dir === "" || v.dir.length > 4096) return null;
	if (typeof v.hash !== "string" || !HASH.test(v.hash)) return null;
	const grants = Array.isArray(v.grants) ? v.grants.filter(isPluginPermission) : [];
	return {
		id: v.id,
		version: v.version,
		source: v.source,
		dir: v.dir,
		hash: v.hash,
		enabled: v.enabled === true,
		grants: [...new Set(grants)],
		lastError: typeof v.lastError === "string" && v.lastError ? v.lastError.slice(0, 500) : null,
		installedAt: typeof v.installedAt === "string" ? v.installedAt.slice(0, 40) : "",
		...(asOrigin(v.origin) ? { origin: asOrigin(v.origin) as PluginRowOrigin } : {}),
	};
}

function asOrigin(value: unknown): PluginRowOrigin | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (typeof v.url !== "string" || !v.url.startsWith("https://") || v.url.length > 4096) return null;
	return {
		url: v.url,
		site: typeof v.site === "string" && v.site.startsWith("https://") && v.site.length <= 300 ? v.site : null,
		sha256: typeof v.sha256 === "string" && HASH.test(v.sha256) ? v.sha256 : null,
	};
}

/**
 * The rows in a `plugins.json`. A file that is not one gives no rows; a row
 * that is not one is left out, as is a second row for an id. Nothing here
 * throws: a damaged list must not stop the app.
 */
export function parseRegistry(text: string): PluginRow[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") return [];
	const file = parsed as { version?: unknown; plugins?: unknown };
	if (file.version !== PLUGIN_REGISTRY_VERSION || !Array.isArray(file.plugins)) return [];
	const rows: PluginRow[] = [];
	for (const entry of file.plugins) {
		const row = asRow(entry);
		if (row && !rows.some((r) => r.id === row.id)) rows.push(row);
	}
	return rows;
}

export function serializeRegistry(rows: readonly PluginRow[]): string {
	return `${JSON.stringify({ version: PLUGIN_REGISTRY_VERSION, plugins: rows }, null, "\t")}\n`;
}

export function findRow(rows: readonly PluginRow[], id: string): PluginRow | null {
	return rows.find((row) => row.id === id) ?? null;
}

function replaceRow(rows: readonly PluginRow[], row: PluginRow): PluginRow[] {
	return rows.some((r) => r.id === row.id) ? rows.map((r) => (r.id === row.id ? row : r)) : [...rows, row];
}

/**
 * Why a plugin may not be added beside the ones already there, or null when
 * it may. Asked before anything is unpacked.
 *
 * - Another plugin already has its short id (`shortPluginId`): the two would
 *   share tool names.
 * - A package replaces a package only with a higher version.
 * - A package and a developer folder never stand in for each other: one is
 *   removed first, so it is always plain which code runs.
 */
export function installRefusal(
	rows: readonly PluginRow[],
	incoming: { id: string; version: string; source: PluginRowSource; dir?: string },
	/** How an id is shortened; a test passes one that collides on purpose. */
	shortOf: (id: string) => string = shortPluginId,
): string | null {
	const short = shortOf(incoming.id);
	const clash = rows.find((row) => row.id !== incoming.id && shortOf(row.id) === short);
	if (clash) {
		return pluginStatusFill("idClash", { other: clash.id });
	}
	const current = findRow(rows, incoming.id);
	if (!current) return null;
	// An address is added once: there is no newer version of it to install over the old one.
	if (incoming.source === "tool-server") return pluginStatusFill("serverAlreadyAdded");
	if (current.source !== incoming.source) {
		return current.source === "folder"
			? pluginStatusFill("loadedFromFolder")
			: current.source === "tool-server"
				? pluginStatusFill("addedAsServer")
				: pluginStatusFill("installedFromFile");
	}
	if (incoming.source === "folder") {
		return incoming.dir !== undefined && incoming.dir !== current.dir ? pluginStatusFill("loadedFromOtherFolder") : null;
	}
	const order = comparePluginVersions(incoming.version, current.version);
	if (order === 0) return pluginStatusFill("versionInstalled", { version: current.version });
	if (order < 0) return pluginStatusFill("newerInstalled", { current: current.version, incoming: incoming.version });
	return null;
}

/**
 * Add a plugin, or replace the version that was there. It is switched off.
 * An update keeps the grants the new manifest still asks for; a developer
 * folder loaded again keeps them only while its manifest is the same.
 */
export function installRow(
	rows: readonly PluginRow[],
	incoming: { manifest: Pick<PluginManifest, "id" | "version" | "permissions">; source: PluginRowSource; dir: string; hash: string; now: string; origin?: PluginRowOrigin | null },
): RegistryChange {
	const { manifest, source, dir, hash, now, origin } = incoming;
	const refusal = installRefusal(rows, { id: manifest.id, version: manifest.version, source, dir });
	if (refusal) return { ok: false, error: refusal };
	const current = findRow(rows, manifest.id);
	const row: PluginRow = {
		id: manifest.id,
		version: manifest.version,
		source,
		dir,
		hash,
		enabled: false,
		grants: current ? permissionsKept(current.grants, manifest) : [],
		lastError: null,
		installedAt: now,
		...(origin ? { origin } : {}),
	};
	return { ok: true, rows: replaceRow(rows, row), row };
}

/**
 * Switch a plugin on with what the user just approved. The grants are cut
 * down to what the manifest asks for, and kept with the hash of the files as
 * they are now.
 */
export function enableRow(
	rows: readonly PluginRow[],
	id: string,
	approved: { manifest: Pick<PluginManifest, "id" | "version" | "permissions">; hash: string },
): RegistryChange {
	const current = findRow(rows, id);
	if (!current) return { ok: false, error: "That plugin is not installed." };
	if (approved.manifest.id !== id) return { ok: false, error: "The plugin's files are for another plugin." };
	const row: PluginRow = {
		...current,
		version: approved.manifest.version,
		hash: approved.hash,
		enabled: true,
		grants: [...new Set(approved.manifest.permissions)],
		lastError: null,
	};
	return { ok: true, rows: replaceRow(rows, row), row };
}

/** Switch a plugin off. Its grants stay, so switching it on again asks only for what is new. `error` says why when the app did it. */
export function disableRow(rows: readonly PluginRow[], id: string, error: string | null = null): RegistryChange {
	const current = findRow(rows, id);
	if (!current) return { ok: false, error: "That plugin is not installed." };
	const row: PluginRow = { ...current, enabled: false, lastError: error };
	return { ok: true, rows: replaceRow(rows, row), row };
}

/** Take one permission back. The plugin stays on: the calls that need it are refused from then on. */
export function revokeGrant(rows: readonly PluginRow[], id: string, permission: string): RegistryChange {
	const current = findRow(rows, id);
	if (!current) return { ok: false, error: "That plugin is not installed." };
	if (!current.grants.includes(permission as PluginPermission)) return { ok: false, error: "That plugin does not have that permission." };
	const row: PluginRow = { ...current, grants: current.grants.filter((grant) => grant !== permission) };
	return { ok: true, rows: replaceRow(rows, row), row };
}

export function removeRow(rows: readonly PluginRow[], id: string): { ok: true; rows: PluginRow[]; removed: PluginRow } | { ok: false; error: string } {
	const removed = findRow(rows, id);
	if (!removed) return { ok: false, error: "That plugin is not installed." };
	return { ok: true, rows: rows.filter((row) => row.id !== id), removed };
}

/** The sentence a plugin carries when the app switched it off because its files changed. */
export const FILES_CHANGED = "Its files changed since you approved it. Switch it on again to approve them as they are now.";
export const MANIFEST_CHANGED = "What it asks for changed since you approved it. Switch it on again to approve it as it is now.";

/**
 * A plugin's files, looked at again (on start, and on Reload): `found` is the
 * hash they have now, or why they could not be read.
 *
 * - Switched on and the hash differs, or the files cannot be read: switched
 *   off, with a sentence saying why. The grants stay for the prompt to show.
 * - Switched off: left alone, but the sentence is updated when the files
 *   cannot be read.
 * - Unchanged: the row as it was.
 */
export function recheckRow(row: PluginRow, found: { ok: true; hash: string } | { ok: false; error: string }): PluginRow {
	if (!found.ok) return { ...row, enabled: false, lastError: found.error };
	if (found.hash === row.hash) return row;
	if (!row.enabled) return row;
	return { ...row, enabled: false, lastError: row.source === "folder" ? MANIFEST_CHANGED : FILES_CHANGED };
}

/**
 * What the enable prompt lists: every permission the manifest asks for, and
 * for each whether the user approved it before (an update, or switching on
 * again) so the prompt can say which are new.
 */
export function permissionsToApprove(
	row: Pick<PluginRow, "grants">,
	manifest: Pick<PluginManifest, "permissions">,
): Array<{ permission: PluginPermission; approvedBefore: boolean }> {
	return manifest.permissions.map((permission) => ({ permission, approvedBefore: row.grants.includes(permission) }));
}
