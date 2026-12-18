/**
 * Desktop plugins, the main-process side.
 *
 *   <userData>/plugins/<id>/<version>/   a plugin added from an `.aeplugin`
 *   <userData>/plugins.json              the list: what is added, on or off, what was approved
 *   <userData>/plugin-data/<id>/         a plugin's own saved data
 *
 * This process is the authority on every point a plugin could gain from
 * lying about:
 *
 * - **What is installed and approved.** A package is picked with this
 *   process's own file dialog (the page never names a path), checked and
 *   unpacked by lib/desktop/node/plugin-package.ts and added switched off.
 *   Switching one on is a native prompt no page can draw over, and the
 *   approval is stored with the hash of the files. On every start the files
 *   are hashed again; a plugin that changed is switched off.
 * - **Where its files come from.** `ae-plugin://<id>/<token>/…`, answered
 *   here for plugins that are switched on, with a token made in this launch,
 *   under a policy that lets the frame load its own files and nothing else.
 * - **What its frame may ask for.** A frame the editor makes for a plugin is
 *   recorded by its `frameTreeNodeId`; from then on every request
 *   (`pluginRequestCheck`) and navigation (`lockPluginFrames`) from it that is
 *   not for that plugin's own files is cancelled.
 * - **Plugins are for the editor on this computer only** (D15). The bridge
 *   calls answer the top frame of the bundled copy and no one else, and a
 *   plugin's frame can only be made by that page.
 *
 * A **tool server** is a plugin with no code: an MCP address the person typed
 * in ("Add tool server…"). The app writes its `plugin.json` itself
 * (lib/desktop/tool-server-entry.ts) into `plugins/<id>/1.0.0/` and from then
 * on it is a row like any other: off until the same prompt is answered,
 * hashed at start, removed the same way. This process is its MCP client
 * (lib/desktop/node/tool-servers.ts), through the same network rules as a
 * plugin's `fetch`.
 *
 * Two more things happen here since Stage 6:
 *
 * - **A plugin file opened from outside** (a double-click, `open x.aeplugin`,
 *   a file dropped on the window; lib/desktop/plugin-open.ts) goes down the
 *   same road as "Add plugin…": checked, unpacked, added switched off, and
 *   the Plugins tab opens on it. Nothing is switched on without the prompt.
 * - **The block list** (D29, lib/desktop/plugin-blocklist.ts): a file on our
 *   site, read at start and every few hours when online and remembered in
 *   `<userData>/plugin-blocklist.json`. A plugin or tool server on it is
 *   switched off, says why in the Plugins tab, and cannot be switched on
 *   while it stays listed. A fetch that fails changes nothing.
 *
 * The decisions themselves are in lib/desktop/plugin-registry.ts and
 * lib/desktop/plugin-frames.ts, which have tests. The page's side is the
 * broker (packages/actioneditor-editor/services/plugins/), the script plugins
 * load (public/sdk/v1.js, answered here) and the Plugins tab.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
	app,
	type BrowserWindow,
	dialog,
	type IpcMainEvent,
	type IpcMainInvokeEvent,
	ipcMain,
	net,
	protocol,
	type Session,
	shell,
	type WebFrameMain,
	webContents,
} from "electron";
import type {
	DesktopPluginDirectory,
	DesktopPluginDone,
	DesktopPluginEnded,
	DesktopPluginFrameUrl,
	DesktopPluginInfo,
	DesktopPluginOpened,
	DesktopPluginResult,
	DesktopPluginSecretAsk,
	DesktopPluginSecretHas,
	DesktopPluginStorageGet,
	DesktopToolServerCall,
} from "../../lib/desktop/bridge";
import type { PluginFetchFailure, PluginFetchPlugin } from "../../lib/desktop/node/plugin-fetch";
import {
	hashPluginFolder,
	inspectPluginPackage,
	PLUGIN_FILE_EXTENSIONS,
	PLUGIN_PACKAGE_LIMITS,
	readPluginFolder,
	unpackPluginPackage,
} from "../../lib/desktop/node/plugin-package";
import {
	endProcessVerdict,
	isOnOrigin,
	isPluginFrameBirth,
	parseByteRange,
	parsePluginUrl,
	PLUGIN_SCHEME,
	PluginFrameBook,
	pluginBaseUrl,
	pluginContentType,
	pluginNavigationVerdict,
	pluginRequestVerdict,
	pluginResponseHeaders,
	resolvePluginRequest,
	urlForLog,
} from "../../lib/desktop/plugin-frames";
import {
	isPluginId,
	PLUGIN_MANIFEST_FILE,
	PLUGIN_MANIFEST_MAX_BYTES,
	PLUGIN_PACKAGE_SUFFIX,
	type PluginManifest,
	parsePluginManifestText,
	shortPluginId,
} from "../../lib/desktop/plugin-manifest";
import {
	disableRow,
	enableRow,
	findRow,
	installRefusal,
	installRow,
	type PluginRow,
	type PluginRowOrigin,
	parseRegistry,
	permissionsToApprove,
	recheckRow,
	removeRow,
	revokeGrant,
	serializeRegistry,
} from "../../lib/desktop/plugin-registry";
import {
	PLUGIN_STORAGE_FILE,
	type PluginStorageValues,
	parsePluginStorage,
	pluginStorageDelete,
	pluginStorageGet,
	pluginStorageSet,
} from "../../lib/desktop/plugin-storage";
import {
	EMPTY_PLUGIN_BLOCKLIST,
	isPluginBlockSentence,
	PLUGIN_BLOCKLIST_EVERY_MS,
	PLUGIN_BLOCKLIST_MAX_BYTES,
	type PluginBlockEntry,
	type PluginBlocklist,
	PLUGIN_SITE_BLOCKLISTS_MAX,
	parsePluginBlocklist,
	parseSiteBlocklists,
	pluginBlockFor,
	pluginBlockSentence,
	pluginBlocklistUrl,
	pluginSiteBlockSentence,
	pluginSiteBlocklistUrl,
	serializePluginBlocklist,
	serializeSiteBlocklists,
} from "../../lib/desktop/plugin-blocklist";
import {
	asPluginAllowPolicy,
	isPluginNotAllowedSentence,
	PLUGIN_ALLOW_UNKNOWN,
	type PluginAllowPolicy,
	pluginAllowedOn,
	pluginAllowFromManifest,
	pluginNotAllowedSentence,
} from "../../lib/desktop/plugin-allow";
import { isPluginFilePath } from "../../lib/desktop/plugin-open";
import { pluginDesktopMinVersionFromManifest, versionAtLeast } from "../../lib/desktop/plugin-account";
import { isActionEditorSite, type PluginInstallLink, parsePluginLink, pluginDownloadUrl, pluginLinkConfirmText } from "../../lib/desktop/plugin-link";
import { PLUGIN_DIRECTORY_MAX_BYTES, PLUGIN_DIRECTORY_PATH, parsePluginDirectory, type PluginDirectory } from "../../lib/site/plugin-directory";
import { pluginDialogText, pluginPromptText, secretPromptText } from "../../lib/desktop/plugin-prompt";
import { PLUGIN_STATUS_TEXT, pluginStatusFill } from "../../lib/desktop/plugin-status-text";
import { ToolServerBook, type ToolServerParty } from "../../lib/desktop/node/tool-servers";
import { toolServerManifest } from "../../lib/desktop/tool-server-entry";
import { LOCALE_COOKIE, type Locale, resolveLocale } from "../../lib/i18n/locales";
import { log } from "./log";
import { liveOrigin, LOCAL_ORIGIN } from "./origins";
import { initPluginFetch, pluginFetchEngine, pluginsOffline, runtimePorts } from "./plugin-fetch";
import { askForSecret } from "./secret-prompt";
import { deleteSecret, deleteSecretsOf, hasSecret, secretsUnavailableReason, setSecret } from "./secrets";

/**
 * Test switches, for a run no person is watching (they are logged when used):
 * `AE_DESKTOP_PLUGIN_PICK=<path>` answers the "Add plugin…" and "Load a
 * folder" file dialogs with that path; `AE_DESKTOP_PLUGIN_APPROVE=1` (or `0`)
 * answers the permission prompt. As `AE_DESKTOP_AGENT_APPROVE` in agent.ts.
 */
const TEST_PICK = process.env.AE_DESKTOP_PLUGIN_PICK || "";
const TEST_APPROVE = process.env.AE_DESKTOP_PLUGIN_APPROVE;
/**
 * `AE_DESKTOP_PLUGIN_SECRET=<value>` answers the window a key is typed into
 * (`secrets.ask`) with that value. The log says the switch was used, never
 * the value.
 */
const TEST_SECRET = process.env.AE_DESKTOP_PLUGIN_SECRET || "";

/**
 * Test switches for the block list: `AE_DESKTOP_PLUGIN_BLOCKLIST_URL` reads it
 * from an address on this computer (`http://127.0.0.1:<port>/…` and nothing
 * else) in place of the site, and `AE_DESKTOP_PLUGIN_BLOCKLIST_MS` reads it
 * that often. Both are logged when used.
 */
const TEST_BLOCKLIST_URL = process.env.AE_DESKTOP_PLUGIN_BLOCKLIST_URL || "";
const TEST_BLOCKLIST_MS = Number(process.env.AE_DESKTOP_PLUGIN_BLOCKLIST_MS) || 0;
/** `AE_DESKTOP_PLUGIN_DIRECTORY_URL`: read the plugin directory from another site (a test or a preview) in place of ours. */
const TEST_DIRECTORY_URL = process.env.AE_DESKTOP_PLUGIN_DIRECTORY_URL || "";
/** Test switch: read the open site's manifest (its plugin policy) from this address on this computer instead of the site's. */
const TEST_MANIFEST_URL = process.env.AE_DESKTOP_SITE_MANIFEST_URL || "";
/** How long a plugin download may take. */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** The page is told a plugin file was opened from outside on this channel (`plugins.onOpened`). */
const OPENED_CHANNEL = "desktop:plugins-opened";

/** The page is told the list changed on this channel (`plugins.onChanged`). */
const CHANGED_CHANNEL = "desktop:plugins-changed";

/** A plugin's icon is handed to the page as a `data:` address: the page cannot load `ae-plugin:` itself. */
const ICON_MAX_BYTES = 256 * 1024;
const ICON_EXTENSIONS: readonly string[] = ["png", "jpg", "jpeg", "gif", "webp", "svg"];

/** Refusals written to the log this launch; a plugin that keeps knocking must not fill it. */
const REFUSALS_LOGGED_MAX = 50;
let refusalsLogged = 0;

interface Deps {
	/** The app's own check that the page asking may use the bridge at all. */
	trustedSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
	window: () => BrowserWindow | null;
}

let deps: Deps | null = null;
let rows: PluginRow[] = [];
/** The manifest of each row, as last read from its files. A row with none cannot be switched on. */
const manifests = new Map<string, PluginManifest>();
/** The token each switched-on plugin is served under in this launch. */
const tokens = new Map<string, string>();
const book = new PluginFrameBook();
/** The process each plugin's frame was last seen asking for its files from: how a hung one is found once its frame is gone. */
const lastPids = new Map<string, number>();

/** What each tool server listed, and the one way its tools are called. Made in `initPlugins`. */
let servers: ToolServerBook | null = null;

/** A tool server as this process's own list has it; null for anything else. */
function serverParty(id: string): ToolServerParty | null {
	const row = isPluginId(id) ? findRow(rows, id) : undefined;
	const manifest = manifests.get(id);
	const list = manifest?.contributes.mcpServers;
	if (!row || !manifest || !list?.length) return null;
	return { name: manifest.name, enabled: row.enabled, grants: row.grants, servers: list };
}

/** List a tool server's tools again, in the background. Does nothing for a plugin that is not one. */
function refreshServer(id: string): void {
	if (servers && serverParty(id)) void servers.refresh(id);
}

/** The owner a plugin's secrets are kept under in desktop/src/secrets.ts. */
export function pluginSecretOwner(id: string): string {
	return `plugin:${id}`;
}

function pluginsRoot(): string {
	return path.join(app.getPath("userData"), "plugins");
}
function registryFile(): string {
	return path.join(app.getPath("userData"), "plugins.json");
}
function dataDir(id: string): string {
	return path.join(app.getPath("userData"), "plugin-data", id);
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function newToken(): string {
	return randomBytes(16).toString("hex");
}

// ---------------------------------------------------------------- the list

function loadRegistry(): void {
	try {
		rows = parseRegistry(fs.readFileSync(registryFile(), "utf8"));
	} catch {
		rows = [];
	}
}

/** Through a temp file and a rename, so a crash leaves the old list or the new one. */
function saveRegistry(): void {
	const file = registryFile();
	const temp = `${file}.${process.pid}.tmp`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(temp, serializeRegistry(rows), { mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (err) {
		fs.rmSync(temp, { force: true });
		log("plugins", `could not save the list: ${message(err)}`);
	}
}

/**
 * A plugin's files as they are now: its manifest and the hash an approval is
 * tied to (every file for a package, `plugin.json` alone for a developer
 * folder).
 */
async function readFiles(row: Pick<PluginRow, "id" | "dir" | "source">): Promise<{ ok: true; manifest: PluginManifest; hash: string } | { ok: false; error: string }> {
	if (row.source === "folder") {
		const read = await readPluginFolder(row.dir);
		if (!read.ok) return read;
		if (read.manifest.id !== row.id) return { ok: false, error: "The folder now holds another plugin." };
		return { ok: true, manifest: read.manifest, hash: read.hash };
	}
	const hashed = await hashPluginFolder(row.dir);
	if (!hashed.ok) return hashed;
	let text: string;
	try {
		const file = path.join(row.dir, PLUGIN_MANIFEST_FILE);
		if ((await fsp.lstat(file)).size > PLUGIN_MANIFEST_MAX_BYTES) return { ok: false, error: "plugin.json is too large to be a plugin's description." };
		text = await fsp.readFile(file, "utf8");
	} catch {
		return { ok: false, error: "The plugin's files are not there." };
	}
	// Only the entry the app wrote for a tool server may (and must) have a `toolserver.` id.
	const parsed = parsePluginManifestText(text, { toolServer: row.source === "tool-server" });
	if (!parsed.ok) return parsed;
	if (parsed.manifest.id !== row.id) return { ok: false, error: "The plugin's files are for another plugin." };
	return { ok: true, manifest: parsed.manifest, hash: hashed.hash };
}

/** Look at one plugin's files again and switch it off if they are not what was approved. Returns the row as it is afterwards. */
async function recheck(id: string): Promise<PluginRow | null> {
	const row = findRow(rows, id);
	if (!row) return null;
	const files = await readFiles(row);
	if (files.ok) manifests.set(id, files.manifest);
	else manifests.delete(id);
	const next = recheckRow(row, files.ok ? { ok: true, hash: files.hash } : files);
	if (next !== row) {
		rows = rows.map((r) => (r.id === id ? next : r));
		if (row.enabled && !next.enabled) log("plugins", `${id} switched off: ${next.lastError}`);
	}
	if (!next.enabled) tokens.delete(id);
	return next;
}

function describe(row: PluginRow): DesktopPluginInfo {
	const manifest = manifests.get(row.id) ?? null;
	const owner = pluginSecretOwner(row.id);
	return {
		id: row.id,
		shortId: shortPluginId(row.id),
		name: manifest?.name ?? row.id,
		version: manifest?.version ?? row.version,
		author: manifest?.author ?? "",
		...(manifest?.description ? { description: manifest.description } : {}),
		source: row.source,
		enabled: row.enabled,
		permissions: manifest ? [...manifest.permissions] : [],
		grants: [...row.grants],
		lastError: row.lastError,
		hasPage: Boolean(manifest?.main),
		contributes: manifest?.contributes ?? {},
		secrets: (manifest?.secrets ?? []).map((secret) => ({
			name: secret.name,
			label: secret.label,
			sendTo: [...secret.sendTo],
			set: hasSecret(owner, secret.name),
		})),
		...(manifest?.contributes.mcpServers?.length ? { server: servers?.state(row.id) } : {}),
		...(row.origin ? { origin: { url: row.origin.url, site: row.origin.site } } : {}),
		...blockedInfo(row),
	};
}

// ---------------------------------------------------------------- the block list

/** The list in force: the last one read from the site, or the one remembered from an earlier launch. */
let blocklist: PluginBlocklist = EMPTY_PLUGIN_BLOCKLIST;

function blocklistFile(): string {
	return path.join(app.getPath("userData"), "plugin-blocklist.json");
}

/** Each site's own list, by the site's origin: it reaches only the plugins installed from that site's directory. */
let siteBlocklists = new Map<string, PluginBlocklist>();

function siteBlocklistsFile(): string {
	return path.join(app.getPath("userData"), "plugin-site-blocklists.json");
}

interface Block {
	entry: PluginBlockEntry;
	/** The site whose own list blocks it, or whose policy does not allow it; null for ours. */
	site: string | null;
	/** Not on any block list: the open site's plugin policy does not allow it (D34). */
	notAllowed?: boolean;
}

/**
 * The open site's plugin policy (D34, lib/desktop/plugin-allow.ts). The open
 * work is always on our site until the Sites list (sites stage 6). Read from
 * the site's manifest with the block lists, and remembered for offline starts.
 */
let workPolicy: PluginAllowPolicy = PLUGIN_ALLOW_UNKNOWN;
/**
 * The oldest app the live site gives plugins to in its online window
 * (`plugins.desktopMinVersion` in its manifest, stage P5, D41). Null until a
 * manifest stating one has been read: until then plugins stay with the
 * bundled copy, as before.
 */
let liveMinVersion: string | null = null;

/** Plugins in the signed-in online window: the live site asks for an app at least this old, and this one is. */
export function livePluginsOn(): boolean {
	return liveMinVersion !== null && versionAtLeast(app.getVersion(), liveMinVersion);
}

/** A top frame plugins are given to: the bundled copy, and the live site when `livePluginsOn`. */
function isPluginHostUrl(url: string | null | undefined): boolean {
	return isOnOrigin(url, LOCAL_ORIGIN) || (livePluginsOn() && isOnOrigin(url, liveOrigin()));
}

function workPolicyFile(): string {
	return path.join(app.getPath("userData"), "plugin-site-policy.json");
}

/** What holds this row off: our list or its site's, or the open site's policy. Null when it may run. `hash` is the files' hash now, when it was just read. */
function blockOf(row: PluginRow, hash?: string): Block | null {
	if (blocklist.blocked.length || siteBlocklists.size) {
		const manifest = manifests.get(row.id);
		const block = pluginBlockFor(blocklist, siteBlocklists, {
			id: row.id,
			hashes: [row.hash, hash],
			addresses: (manifest?.contributes.mcpServers ?? []).map((server) => server.url),
			site: row.origin?.site ?? null,
		});
		if (block) return block;
	}
	if (!pluginAllowedOn(workPolicy, liveOrigin(), { source: row.source, site: row.origin?.site ?? null })) {
		return { entry: { reason: "" }, site: liveOrigin(), notAllowed: true };
	}
	return null;
}

/** A row's last error that a block list or the policy left there. */
function isHeldSentence(sentence: string | null | undefined): boolean {
	return isPluginBlockSentence(sentence) || isPluginNotAllowedSentence(sentence);
}

function hostOf(site: string): string {
	try {
		return new URL(site).host;
	} catch {
		return site;
	}
}

function blockSentence(block: Block, toolServer: boolean): string {
	if (block.notAllowed && block.site) return pluginNotAllowedSentence(hostOf(block.site));
	return block.site ? pluginSiteBlockSentence(block.entry, hostOf(block.site)) : pluginBlockSentence(block.entry, toolServer);
}

function refusedBecauseBlocked(row: PluginRow, block: Block): string {
	if (block.notAllowed && block.site) return pluginStatusFill("notAllowedRefused", { site: hostOf(block.site) });
	if (block.site) return pluginStatusFill("blockedBySiteRefused", { site: hostOf(block.site) });
	return isServerRow(row) ? PLUGIN_STATUS_TEXT.blockedServerRefused : PLUGIN_STATUS_TEXT.blockedPluginRefused;
}

function isServerRow(row: PluginRow): boolean {
	return row.source === "tool-server" || Boolean(manifests.get(row.id)?.contributes.mcpServers?.length);
}

function blockedInfo(row: PluginRow): { blocked?: { reason: string; site?: string; notAllowed?: boolean } } {
	const block = blockOf(row);
	return block ? { blocked: { reason: block.entry.reason, ...(block.site ? { site: hostOf(block.site) } : {}), ...(block.notAllowed ? { notAllowed: true } : {}) } } : {};
}

/** The copy kept from an earlier launch, so a block holds with no connection. A missing or damaged file is an empty list. */
function loadBlocklist(): void {
	try {
		const parsed = parsePluginBlocklist(fs.readFileSync(blocklistFile(), "utf8"));
		if (parsed.ok) blocklist = parsed.list;
	} catch {
		/* none remembered yet */
	}
	try {
		siteBlocklists = parseSiteBlocklists(fs.readFileSync(siteBlocklistsFile(), "utf8"));
	} catch {
		/* none remembered yet */
	}
	try {
		const kept = JSON.parse(fs.readFileSync(workPolicyFile(), "utf8")) as { site?: unknown; allow?: unknown; desktopMinVersion?: unknown };
		const allow = asPluginAllowPolicy(kept.allow);
		if (allow && kept.site === liveOrigin()) workPolicy = allow;
		if (kept.site === liveOrigin()) liveMinVersion = pluginDesktopMinVersionFromManifest(JSON.stringify({ plugins: { desktopMinVersion: kept.desktopMinVersion } }));
	} catch {
		/* none remembered yet */
	}
}

/**
 * Read the open site's plugin policy from its manifest. A site that cannot
 * be reached, or a manifest without one, keeps the policy from last time.
 * Never rejects.
 */
async function fetchWorkPolicy(): Promise<void> {
	if (pluginsOffline() || !net.isOnline()) return;
	let url = `${liveOrigin()}/.well-known/action-editor`;
	try {
		const test = TEST_MANIFEST_URL ? new URL(TEST_MANIFEST_URL) : null;
		if (test && test.protocol === "http:" && test.hostname === "127.0.0.1") url = test.href;
	} catch {
		/* not an address: the site's own is used */
	}
	try {
		const res = await net.fetch(url, { cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
		if (!res.ok) throw new Error(`the site answered ${res.status}`);
		const text = await res.text();
		const allow = pluginAllowFromManifest(text) ?? workPolicy;
		// A site that states no minimum gives its online window no plugins.
		const minVersion = pluginDesktopMinVersionFromManifest(text);
		if (allow === workPolicy && minVersion === liveMinVersion) return;
		const wasLive = livePluginsOn();
		workPolicy = allow;
		liveMinVersion = minVersion;
		if (livePluginsOn() !== wasLive) log("plugins", `plugins in ${hostOf(liveOrigin())}'s online window: ${livePluginsOn() ? "on" : `off (the site asks for app ${minVersion ?? "(none stated)"})`}`);
		const file = workPolicyFile();
		const temp = `${file}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(temp, `${JSON.stringify({ site: liveOrigin(), allow, desktopMinVersion: minVersion })}\n`, { mode: 0o600 });
			fs.renameSync(temp, file);
		} catch (err) {
			fs.rmSync(temp, { force: true });
			log("plugins", `could not remember the site's plugin policy: ${message(err)}`);
		}
		log("plugins", `${hostOf(liveOrigin())}'s plugin policy is ${allow}`);
		await inTurn(async () => applyBlocklist());
		notifyChanged();
	} catch (err) {
		log("plugins", `${hostOf(liveOrigin())}'s plugin policy could not be read (${message(err)}); the one from last time stays in force`);
	}
}

function saveSiteBlocklists(): void {
	const file = siteBlocklistsFile();
	const temp = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temp, serializeSiteBlocklists(siteBlocklists), { mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (err) {
		fs.rmSync(temp, { force: true });
		log("plugins", `could not remember the sites' block lists: ${message(err)}`);
	}
}

function saveBlocklist(): void {
	const file = blocklistFile();
	const temp = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(temp, serializePluginBlocklist(blocklist), { mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (err) {
		fs.rmSync(temp, { force: true });
		log("plugins", `could not remember the block list: ${message(err)}`);
	}
}

/**
 * Hold every row against the list in force: one that is listed and on is
 * switched off with the reason, and one that is no longer listed loses the
 * sentence the block left on it. Returns whether anything changed.
 */
function applyBlocklist(): boolean {
	let changed = false;
	for (const row of [...rows]) {
		const block = blockOf(row);
		const entry = block?.entry;
		// Also when the sentence it carries is another one: blocked now where it was only not allowed, or the reverse.
		if (block && entry && (row.enabled || row.lastError !== blockSentence(block, isServerRow(row)))) {
			const change = disableRow(rows, row.id, blockSentence(block, isServerRow(row)));
			if (!change.ok) continue;
			rows = change.rows;
			tokens.delete(row.id);
			pluginFetchEngine()?.forget(row.id);
			servers?.forget(row.id);
			changed = true;
			const why = block.notAllowed ? `not allowed by ${hostOf(block.site ?? liveOrigin())}'s plugin policy` : `on ${block.site ? `${hostOf(block.site)}'s` : "the"} block list`;
			log("plugins", `${row.id} is ${why}${row.enabled ? " and was switched off" : ""}${entry.reason ? `: ${entry.reason}` : ""}`);
		} else if (!entry && isHeldSentence(row.lastError)) {
			rows = rows.map((r) => (r.id === row.id ? { ...r, lastError: null } : r));
			changed = true;
			log("plugins", `${row.id} is no longer blocked or held by the site's policy; it stays off until it is switched on`);
		}
	}
	if (changed) saveRegistry();
	return changed;
}

let blocklistFailureLogged = false;

/**
 * Read the list from the site. Skipped with no connection and under
 * `AE_DESKTOP_OFFLINE=1`. Anything that goes wrong (no answer, an error
 * page, a file that is not the list) is logged once and changes nothing:
 * the list from last time stays in force. Never rejects.
 */
async function fetchBlocklist(): Promise<void> {
	if (pluginsOffline() || !net.isOnline()) return;
	const url = pluginBlocklistUrl(liveOrigin(), TEST_BLOCKLIST_URL);
	try {
		const res = await net.fetch(url, { cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
		if (!res.ok) throw new Error(`the site answered ${res.status}`);
		if (Number(res.headers.get("content-length") ?? 0) > PLUGIN_BLOCKLIST_MAX_BYTES) throw new Error("the file is too large");
		const parsed = parsePluginBlocklist(await res.text());
		if (!parsed.ok) throw new Error(`the file is not a block list (${parsed.error})`);
		blocklistFailureLogged = false;
		if (serializePluginBlocklist(parsed.list) !== serializePluginBlocklist(blocklist)) {
			blocklist = parsed.list;
			saveBlocklist();
			log("plugins", `the block list was read: ${blocklist.blocked.length} entr${blocklist.blocked.length === 1 ? "y" : "ies"}${blocklist.updated ? `, dated ${blocklist.updated}` : ""}`);
			await inTurn(async () => applyBlocklist());
			// Told even when no row changed: a row that was already off now shows as blocked, or no longer does.
			notifyChanged();
		}
	} catch (err) {
		if (!blocklistFailureLogged) {
			blocklistFailureLogged = true;
			log("plugins", `the block list could not be read (${message(err)}); the one from last time stays in force`);
		}
	}
	await fetchSiteBlocklists();
	await fetchWorkPolicy();
}

/**
 * Read the own list of each site the app installed a plugin from, through
 * that site's directory. A site that cannot be reached keeps its list from
 * last time; a site no plugin comes from any more is forgotten. Never rejects.
 */
async function fetchSiteBlocklists(): Promise<void> {
	if (pluginsOffline() || !net.isOnline()) return;
	const sites = [...new Set(rows.map((row) => row.origin?.site).filter((site): site is string => Boolean(site && pluginSiteBlocklistUrl(site))))].slice(
		0,
		PLUGIN_SITE_BLOCKLISTS_MAX,
	);
	const next = new Map<string, PluginBlocklist>();
	for (const site of sites) {
		const kept = siteBlocklists.get(site);
		try {
			const res = await net.fetch(pluginSiteBlocklistUrl(site) as string, { cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
			if (!res.ok) throw new Error(`the site answered ${res.status}`);
			if (Number(res.headers.get("content-length") ?? 0) > PLUGIN_BLOCKLIST_MAX_BYTES) throw new Error("the file is too large");
			const parsed = parsePluginBlocklist(await res.text());
			if (!parsed.ok) throw new Error(`the file is not a block list (${parsed.error})`);
			next.set(site, parsed.list);
		} catch (err) {
			if (kept) next.set(site, kept);
			log("plugins", `${hostOf(site)}'s block list could not be read (${message(err)})${kept ? "; the one from last time stays in force" : ""}`);
		}
	}
	if (serializeSiteBlocklists(next) === serializeSiteBlocklists(siteBlocklists)) return;
	siteBlocklists = next;
	saveSiteBlocklists();
	log("plugins", `the sites' block lists were read: ${[...next].map(([site, list]) => `${hostOf(site)} ${list.blocked.length}`).join(", ") || "none"}`);
	await inTurn(async () => applyBlocklist());
	notifyChanged();
}

function startBlocklist(): void {
	if (pluginsOffline()) {
		log("plugins", `offline test: the block list is not read from the site; ${blocklist.blocked.length} remembered entr${blocklist.blocked.length === 1 ? "y stays" : "ies stay"} in force`);
		return;
	}
	if (TEST_BLOCKLIST_URL) log("plugins", "test switch: the block list is read from AE_DESKTOP_PLUGIN_BLOCKLIST_URL");
	const every = TEST_BLOCKLIST_MS >= 1000 ? TEST_BLOCKLIST_MS : PLUGIN_BLOCKLIST_EVERY_MS;
	void fetchBlocklist();
	setInterval(() => void fetchBlocklist(), every).unref();
}

/** One change to the list at a time: a prompt left open holds the next call until it is answered. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
	const next = queue.then(work, work);
	queue = next.catch(() => undefined);
	return next;
}

// ---------------------------------------------------------------- adding

async function pick(kind: "file" | "folder"): Promise<string | null> {
	if (TEST_PICK) {
		log("plugins", "test switch: the file dialog was answered by AE_DESKTOP_PLUGIN_PICK");
		return TEST_PICK;
	}
	const win = deps?.window();
	// In the editor's language, like the prompt (`promptLocale`).
	const locale = await promptLocale();
	const options =
		kind === "file"
			? {
					title: pluginDialogText(locale, "addTitle"),
					properties: ["openFile" as const],
					filters: [{ name: pluginDialogText(locale, "addFilter"), extensions: [PLUGIN_PACKAGE_SUFFIX.slice(1)] }],
				}
			: { title: pluginDialogText(locale, "folderTitle"), properties: ["openDirectory" as const] };
	const picked = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
	return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0];
}

/** Delete a folder, but only one that is inside `home`. */
async function removeInside(home: string, target: string): Promise<void> {
	const inside = path.resolve(target);
	if (!inside.startsWith(path.resolve(home) + path.sep)) return;
	await fsp.rm(inside, { recursive: true, force: true }).catch((err) => log("plugins", `could not delete old files: ${message(err)}`));
}

async function addPackage(): Promise<DesktopPluginResult> {
	const file = await pick("file");
	if (!file) return { ok: false, error: "No file was picked.", canceled: true };
	return addPackageFile(file);
}

/**
 * Add the plugin in one `.aeplugin` file: picked in the app's dialog,
 * opened from outside the app, or dropped on the window. It is checked,
 * unpacked and added switched off, whichever way it came.
 */
async function addPackageFile(file: string): Promise<DesktopPluginResult> {
	// Read once: what is checked is what is unpacked.
	let bytes: Buffer;
	try {
		const stat = await fsp.stat(file);
		if (!stat.isFile()) return { ok: false, error: pluginStatusFill("fileDamaged") };
		if (stat.size > PLUGIN_PACKAGE_LIMITS.maxPackedBytes) {
			return { ok: false, error: pluginStatusFill("fileTooLarge", { size: `${Math.round(PLUGIN_PACKAGE_LIMITS.maxPackedBytes / (1024 * 1024))} MB` }) };
		}
		bytes = await fsp.readFile(file);
	} catch {
		return { ok: false, error: pluginStatusFill("fileUnreadable") };
	}
	return addPackageBytes(bytes, null);
}

/**
 * Add a plugin from the bytes of an `.aeplugin`: a file read from disk, or a
 * download (`origin` says from where). Checked, unpacked and added switched
 * off either way.
 */
async function addPackageBytes(bytes: Buffer, origin: PluginRowOrigin | null): Promise<DesktopPluginResult> {
	const inspected = await inspectPluginPackage(bytes);
	if (!inspected.ok) return inspected;
	const { manifest } = inspected;
	const refusal = installRefusal(rows, { id: manifest.id, version: manifest.version, source: "package" });
	if (refusal) return { ok: false, error: refusal };
	const before = findRow(rows, manifest.id);
	const unpacked = await unpackPluginPackage(bytes, pluginsRoot());
	if (!unpacked.ok) return unpacked;
	const change = installRow(rows, { manifest: unpacked.manifest, source: "package", dir: unpacked.dir, hash: unpacked.hash, now: new Date().toISOString(), origin });
	if (!change.ok) {
		await removeInside(pluginsRoot(), unpacked.dir);
		return change;
	}
	rows = change.rows;
	manifests.set(manifest.id, unpacked.manifest);
	tokens.delete(manifest.id);
	saveRegistry();
	if (before && before.dir !== unpacked.dir) await removeInside(pluginsRoot(), before.dir);
	log("plugins", `${before ? "updated" : "added"} ${manifest.id} ${manifest.version} (${unpacked.files.length} files)${origin ? ` from ${origin.url}` : ""}, switched off`);
	return { ok: true, plugin: describe(change.row) };
}

// ---------------------------------------------------------------- links and the directory (D38, stage P1)

/**
 * Download one `.aeplugin` in this process: https only, never more than the
 * package limit, within the time limit. The page never touches the bytes.
 */
async function downloadPackage(url: string): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string }> {
	if (pluginsOffline() || !net.isOnline()) return { ok: false, error: PLUGIN_STATUS_TEXT.offline };
	const max = PLUGIN_PACKAGE_LIMITS.maxPackedBytes;
	const tooLarge = { ok: false as const, error: pluginStatusFill("fileTooLarge", { size: `${Math.round(max / (1024 * 1024))} MB` }) };
	try {
		const res = await net.fetch(url, { cache: "no-store", credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
		// A redirect may move the file to storage on another host, but never off https.
		if (!pluginDownloadUrl(res.url || url)) return { ok: false, error: pluginStatusFill("linkBroken") };
		if (!res.ok || !res.body) {
			log("plugins", `download of ${url} answered ${res.status}`);
			return { ok: false, error: pluginStatusFill("downloadFailed") };
		}
		if (Number(res.headers.get("content-length") ?? 0) > max) return tooLarge;
		const chunks: Buffer[] = [];
		let size = 0;
		const reader = res.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > max) {
				await reader.cancel().catch(() => {});
				return tooLarge;
			}
			chunks.push(Buffer.from(value));
		}
		return { ok: true, bytes: Buffer.concat(chunks, size) };
	} catch (err) {
		log("plugins", `download of ${url} failed: ${message(err)}`);
		return { ok: false, error: pluginStatusFill("downloadFailed") };
	}
}

/**
 * Add the plugin a link names (lib/desktop/plugin-link.ts): download it,
 * check it against the link's sha256 when there is one, then add it as a
 * picked file is added, switched off, remembering where it came from.
 */
async function addPackageLink(link: PluginInstallLink): Promise<DesktopPluginResult> {
	const got = await downloadPackage(link.url);
	if (!got.ok) return got;
	const sha256 = createHash("sha256").update(got.bytes).digest("hex");
	if (link.sha256 && link.sha256 !== sha256) {
		log("plugins", `download of ${link.url} refused: sha256 ${sha256} is not the ${link.sha256} the link names`);
		return { ok: false, error: pluginStatusFill("downloadMismatch") };
	}
	const added = await addPackageBytes(got.bytes, { url: link.url, site: link.site, sha256 });
	// A plugin from a new site: read that site's own list now, not hours from now.
	if (added.ok && link.site && !siteBlocklists.has(link.site)) void fetchSiteBlocklists();
	return added;
}

/** The directory this app reads: ours (D31), or a test's. */
function directoryUrl(): { url: string; origin: string } {
	if (TEST_DIRECTORY_URL) return { url: TEST_DIRECTORY_URL, origin: new URL(TEST_DIRECTORY_URL).origin };
	return { url: `${liveOrigin()}${PLUGIN_DIRECTORY_PATH}`, origin: liveOrigin() };
}

async function readDirectory(): Promise<{ ok: true; directory: PluginDirectory } | { ok: false; error: string }> {
	if (pluginsOffline() || !net.isOnline()) return { ok: false, error: PLUGIN_STATUS_TEXT.offline };
	const { url, origin } = directoryUrl();
	try {
		const res = await net.fetch(url, { cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(15_000) });
		if (!res.ok) throw new Error(`the site answered ${res.status}`);
		if (Number(res.headers.get("content-length") ?? 0) > PLUGIN_DIRECTORY_MAX_BYTES) throw new Error("the directory is too large");
		const parsed = parsePluginDirectory(await res.text(), origin);
		if (!parsed.ok) throw new Error(parsed.error);
		return parsed;
	} catch (err) {
		log("plugins", `the plugin directory could not be read: ${message(err)}`);
		return { ok: false, error: "directory" };
	}
}

/** The directory for the Plugins tab, each entry with the version installed here (null when not installed). */
async function listDirectory(): Promise<DesktopPluginDirectory> {
	const read = await readDirectory();
	if (!read.ok) return { ok: false, error: read.error };
	const { directory } = read;
	return {
		ok: true,
		site: directory.site,
		plugins: directory.plugins.map((entry) => ({
			id: entry.id,
			name: entry.name,
			author: entry.author,
			description: entry.description,
			version: entry.version,
			permissions: [...entry.permissions],
			sizeBytes: entry.sizeBytes,
			installedVersion: findRow(rows, entry.id)?.version ?? null,
		})),
	};
}

/** Install one entry of the directory by its id. The directory is read again here: the page names an id, never an address or a hash. */
async function installFromDirectory(id: string): Promise<DesktopPluginResult> {
	const read = await readDirectory();
	if (!read.ok) return { ok: false, error: read.error };
	const entry = read.directory.plugins.find((p) => p.id === id);
	if (!entry) return { ok: false, error: pluginStatusFill("linkBroken") };
	return addPackageLink({ url: entry.download, sha256: entry.sha256, site: read.directory.site.origin });
}

async function addFolder(): Promise<DesktopPluginResult> {
	const picked = await pick("folder");
	if (!picked) return { ok: false, error: "No folder was picked.", canceled: true };
	let dir: string;
	try {
		dir = await fsp.realpath(picked);
	} catch {
		return { ok: false, error: "The plugin's folder is not there." };
	}
	const read = await readPluginFolder(dir);
	if (!read.ok) return read;
	const change = installRow(rows, { manifest: read.manifest, source: "folder", dir, hash: read.hash, now: new Date().toISOString() });
	if (!change.ok) return change;
	rows = change.rows;
	manifests.set(read.manifest.id, read.manifest);
	tokens.delete(read.manifest.id);
	saveRegistry();
	log("plugins", `loaded developer folder for ${read.manifest.id} ${read.manifest.version}, switched off`);
	return { ok: true, plugin: describe(change.row) };
}

/**
 * "Add tool server…": an address the person typed, and no file. The app
 * writes the `plugin.json` it stands for, checked by the same rules as a
 * plugin author's, and adds it switched off.
 */
async function addServer(input: unknown): Promise<DesktopPluginResult> {
	const given = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
	const made = toolServerManifest({ address: given.address, name: given.name, needsKey: given.needsKey }, runtimePorts());
	if (!made.ok) return made;
	const { manifest } = made;
	const refusal = installRefusal(rows, { id: manifest.id, version: manifest.version, source: "tool-server" });
	if (refusal) return { ok: false, error: refusal };
	const dir = path.join(pluginsRoot(), manifest.id, manifest.version);
	try {
		await fsp.mkdir(dir, { recursive: true });
		await fsp.writeFile(path.join(dir, PLUGIN_MANIFEST_FILE), `${JSON.stringify(manifest, null, "\t")}\n`, { mode: 0o600 });
	} catch (err) {
		log("plugins", `could not write a tool server's entry: ${message(err)}`);
		return { ok: false, error: "The tool server could not be saved on this computer." };
	}
	// Read back as it will be read at every start: what is approved is what is on the disk.
	const files = await readFiles({ id: manifest.id, dir, source: "tool-server" });
	if (!files.ok) {
		await removeInside(pluginsRoot(), path.join(pluginsRoot(), manifest.id));
		return files;
	}
	const change = installRow(rows, { manifest: files.manifest, source: "tool-server", dir, hash: files.hash, now: new Date().toISOString() });
	if (!change.ok) {
		await removeInside(pluginsRoot(), path.join(pluginsRoot(), manifest.id));
		return change;
	}
	rows = change.rows;
	manifests.set(manifest.id, files.manifest);
	saveRegistry();
	log("plugins", `added the tool server ${manifest.id} at ${urlForLog(files.manifest.contributes.mcpServers?.[0]?.url ?? "")}, switched off`);
	return { ok: true, plugin: describe(change.row) };
}

// ---------------------------------------------------------------- switching on

/**
 * The language the editor is shown in: the picker's cookie on the bundled
 * copy, else the system's languages, as the page itself decides
 * (lib/i18n/request.ts). The prompt is worded in it.
 */
async function promptLocale(): Promise<Locale> {
	let picked: string | undefined;
	try {
		const win = deps?.window();
		const jar = win && !win.isDestroyed() ? win.webContents.session.cookies : null;
		picked = (await jar?.get({ url: LOCAL_ORIGIN, name: LOCALE_COOKIE }))?.[0]?.value;
	} catch {
		// No cookie to read: the system's languages decide.
	}
	return resolveLocale(picked, app.getPreferredSystemLanguages().join(","));
}

/**
 * The native prompt: what the plugin is and what it asks to do, in the words
 * the Plugins tab uses (lib/desktop/plugin-prompt.ts). Resolves with whether
 * the person allowed it.
 */
async function askToEnable(row: PluginRow, manifest: PluginManifest, filesChanged: boolean): Promise<boolean> {
	if (TEST_APPROVE === "1" || TEST_APPROVE === "0") {
		log("plugins", `test switch: the permission prompt for ${row.id} was answered by AE_DESKTOP_PLUGIN_APPROVE=${TEST_APPROVE}`);
		return TEST_APPROVE === "1";
	}
	const text = pluginPromptText(await promptLocale(), {
		name: manifest.name,
		author: manifest.author,
		version: manifest.version,
		folder: row.source === "folder",
		server: manifest.contributes.mcpServers?.[0]?.url ?? null,
		filesChanged,
		asks: permissionsToApprove(row, manifest),
		origin: row.origin ? { url: row.origin.url, site: row.origin.site, actionEditor: isActionEditorSite(row.origin.site) } : null,
	});
	const options = {
		type: "question" as const,
		message: text.message,
		detail: text.detail,
		buttons: [...text.buttons],
		defaultId: 0,
		cancelId: 0,
	};
	const win = deps?.window();
	const answer = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
	return answer.response === 1;
}

async function setEnabled(id: string, on: boolean): Promise<DesktopPluginResult> {
	const row = findRow(rows, id);
	if (!row) return { ok: false, error: "That plugin is not installed." };
	if (!on) {
		const change = disableRow(rows, id);
		if (!change.ok) return change;
		rows = change.rows;
		tokens.delete(id);
		pluginFetchEngine()?.forget(id);
		servers?.forget(id);
		saveRegistry();
		log("plugins", `${id} switched off`);
		return { ok: true, plugin: describe(change.row) };
	}
	const files = await readFiles(row);
	if (!files.ok) {
		await recheck(id);
		saveRegistry();
		return files;
	}
	manifests.set(id, files.manifest);
	// On a block list, by its id, its files or its address: no prompt, and it stays off.
	const blockedNow = blockOf(row, files.hash);
	if (blockedNow) {
		log("plugins", `${id} was not switched on: it is on ${blockedNow.site ? `${hostOf(blockedNow.site)}'s` : "the"} block list`);
		return { ok: false, error: refusedBecauseBlocked(row, blockedNow) };
	}
	const allowed = await askToEnable(row, files.manifest, files.hash !== row.hash);
	log("plugins", allowed ? `${id} was allowed: ${files.manifest.permissions.join(", ") || "no permissions"}` : `${id} was not allowed`);
	if (!allowed) return { ok: false, error: "The plugin was not switched on.", canceled: true };
	// What was shown is what is approved: the files must still be the ones the prompt was about.
	const after = await readFiles(row);
	if (!after.ok || after.hash !== files.hash) return { ok: false, error: pluginStatusFill("filesChangedWhileDeciding") };
	// The list may have been read again while the prompt was open.
	const blockedLater = blockOf(row, files.hash);
	if (blockedLater) return { ok: false, error: refusedBecauseBlocked(row, blockedLater) };
	const change = enableRow(rows, id, { manifest: files.manifest, hash: files.hash });
	if (!change.ok) return change;
	rows = change.rows;
	tokens.set(id, newToken());
	saveRegistry();
	// A tool server: connect and list its tools now. The page is told when they are in.
	refreshServer(id);
	return { ok: true, plugin: describe(change.row) };
}

async function revoke(id: string, permission: string): Promise<DesktopPluginResult> {
	const change = revokeGrant(rows, id, permission);
	if (!change.ok) return change;
	rows = change.rows;
	saveRegistry();
	log("plugins", `${id}: "${permission}" was taken back`);
	refreshServer(id);
	return { ok: true, plugin: describe(change.row) };
}

async function remove(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
	const change = removeRow(rows, id);
	if (!change.ok) return change;
	rows = change.rows;
	tokens.delete(id);
	manifests.delete(id);
	pluginFetchEngine()?.forget(id);
	servers?.forget(id);
	saveRegistry();
	// A developer's folder is theirs and stays. A package's files, every version of them, go.
	if (change.removed.source !== "folder" && isPluginId(id)) await removeInside(pluginsRoot(), path.join(pluginsRoot(), id));
	if (isPluginId(id)) await removeInside(path.join(app.getPath("userData"), "plugin-data"), dataDir(id));
	const secrets = deleteSecretsOf(pluginSecretOwner(id));
	log("plugins", `removed ${id}${secrets ? ` and ${secrets} saved key(s)` : ""}`);
	return { ok: true };
}

/**
 * Reload: read the files again (a developer's edits), and give a plugin that
 * is on a new token, so the frames made before it stop being answered and the
 * editor makes a new one.
 */
async function reload(id: string): Promise<DesktopPluginResult> {
	const row = await recheck(id);
	if (!row) return { ok: false, error: "That plugin is not installed." };
	if (row.enabled) tokens.set(id, newToken());
	saveRegistry();
	// A tool server's Reload: ask it for its tools again.
	if (row.enabled) refreshServer(id);
	else servers?.forget(id);
	return { ok: true, plugin: describe(row) };
}

function frameUrl(id: string): DesktopPluginFrameUrl {
	const row = findRow(rows, id);
	const manifest = manifests.get(id);
	const token = tokens.get(id);
	if (!row || !manifest) return { ok: false, error: "That plugin is not installed." };
	if (!row.enabled || !token) return { ok: false, error: "That plugin is switched off." };
	if (!manifest.main) return { ok: false, error: "That plugin has no page of its own." };
	return { ok: true, base: pluginBaseUrl(id, token), main: manifest.main };
}

// ---------------------------------------------------------------- the network and keys

/**
 * A plugin as this process's own list has it, for every request made on its
 * behalf (lib/desktop/node/plugin-fetch.ts). What the page says about a
 * plugin's permissions is never asked.
 */
function fetchParty(id: string): PluginFetchPlugin | null {
	const row = isPluginId(id) ? findRow(rows, id) : undefined;
	const manifest = manifests.get(id);
	if (!row || !manifest) return null;
	return { enabled: row.enabled, grants: row.grants, manifest };
}

/** The secret a plugin declared under `name`, or why there is nothing to do with it. */
function declaredSecret(id: string, name: string): { ok: true; label: string; sendTo: string[]; pluginName: string } | { ok: false; error: string } {
	const party = fetchParty(id);
	if (!party) return { ok: false, error: "That plugin is not installed." };
	const manifest = manifests.get(id);
	const spec = manifest?.secrets.find((secret) => secret.name === name);
	if (!manifest || !spec) return { ok: false, error: `This plugin has no secret named "${name.slice(0, 40)}".` };
	return { ok: true, label: spec.label, sendTo: [...spec.sendTo], pluginName: manifest.name };
}

/** Asking for a key, and using one, is for a plugin that is on and was allowed `secrets`. */
function secretsRefusal(id: string): string | null {
	const party = fetchParty(id);
	if (!party) return "That plugin is not installed.";
	if (!party.enabled) return "That plugin is switched off.";
	if (!party.manifest.permissions.includes("secrets") || !party.grants.includes("secrets")) return 'This plugin does not have the "secrets" permission.';
	return null;
}

function secretHas(id: string, name: string): DesktopPluginSecretHas {
	const spec = declaredSecret(id, name);
	if (!spec.ok) return spec;
	return { ok: true, set: hasSecret(pluginSecretOwner(id), name) };
}

/** One window at a time, and one question per plugin: a plugin that asks in a loop waits for the person. */
let secretTurn: Promise<unknown> = Promise.resolve();
const secretsBeingAsked = new Set<string>();

/**
 * `secrets.ask`: the app's own window (desktop/src/secret-prompt.ts), worded
 * from the manifest's label in the editor's language. What is typed is
 * stored encrypted (desktop/src/secrets.ts) and returned to no one.
 */
function secretAsk(id: string, name: string): Promise<DesktopPluginSecretAsk> {
	const refusal = secretsRefusal(id);
	if (refusal) return Promise.resolve({ ok: false, error: refusal });
	const spec = declaredSecret(id, name);
	if (!spec.ok) return Promise.resolve(spec);
	// Said before the window opens: a key that cannot be kept is not asked for.
	const unavailable = secretsUnavailableReason();
	if (unavailable) return Promise.resolve({ ok: false, error: unavailable });
	if (secretsBeingAsked.has(id)) return Promise.resolve({ ok: false, error: "This plugin is already asking for a key." });
	secretsBeingAsked.add(id);
	const owner = pluginSecretOwner(id);
	const work = async (): Promise<DesktopPluginSecretAsk> => {
		try {
			// Asked again: it may have been switched off or lost the permission while it waited its turn.
			const now = secretsRefusal(id);
			if (now) return { ok: false, error: now };
			let value: string | null;
			if (TEST_SECRET) {
				log("plugins", `test switch: the key window for ${id} ("${name}") was answered by AE_DESKTOP_PLUGIN_SECRET`);
				value = TEST_SECRET;
			} else {
				const locale = await promptLocale();
				value = await askForSecret({
					parent: deps?.window() ?? null,
					lang: locale,
					text: secretPromptText(locale, { name: spec.pluginName, label: spec.label, sendTo: spec.sendTo, replaces: hasSecret(owner, name), server: serverParty(id) !== null }),
				});
			}
			if (value === null) return { ok: false, error: "No key was entered.", canceled: true };
			const saved = setSecret(owner, name, value);
			if (!saved.ok) return saved;
			return { ok: true };
		} finally {
			secretsBeingAsked.delete(id);
			notifyChanged();
			// A tool server that waited for its key can be asked for its tools now.
			refreshServer(id);
		}
	};
	const next = secretTurn.then(work, work);
	secretTurn = next.catch(() => undefined);
	return next;
}

function secretDelete(id: string, name: string): DesktopPluginDone {
	const spec = declaredSecret(id, name);
	if (!spec.ok) return spec;
	deleteSecret(pluginSecretOwner(id), name);
	notifyChanged();
	refreshServer(id);
	return { ok: true };
}

// ---------------------------------------------------------------- saved data, icon, folder

/** One read or write of a plugin's saved data at a time, per plugin. */
const storageTurns = new Map<string, Promise<unknown>>();
function storageTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
	const next = (storageTurns.get(id) ?? Promise.resolve()).then(work, work);
	storageTurns.set(
		id,
		next.catch(() => undefined),
	);
	return next;
}

/** A plugin may use its saved data only while it is installed and switched on. Checked again here, whatever the page says. */
function storageRefusal(id: string): string | null {
	const row = isPluginId(id) ? findRow(rows, id) : undefined;
	if (!row) return "That plugin is not installed.";
	if (!row.enabled) return "That plugin is switched off.";
	return null;
}

async function readStorage(id: string): Promise<PluginStorageValues> {
	try {
		return parsePluginStorage(await fsp.readFile(path.join(dataDir(id), PLUGIN_STORAGE_FILE), "utf8"));
	} catch {
		return parsePluginStorage(null);
	}
}

async function writeStorage(id: string, text: string): Promise<void> {
	const dir = dataDir(id);
	const file = path.join(dir, PLUGIN_STORAGE_FILE);
	const temp = `${file}.${process.pid}.tmp`;
	await fsp.mkdir(dir, { recursive: true });
	try {
		await fsp.writeFile(temp, text, { mode: 0o600 });
		await fsp.rename(temp, file);
	} catch (err) {
		await fsp.rm(temp, { force: true }).catch(() => undefined);
		throw err;
	}
}

function storageGet(id: string, key: unknown): Promise<DesktopPluginStorageGet> {
	const refusal = storageRefusal(id);
	if (refusal) return Promise.resolve({ ok: false, error: refusal });
	return storageTurn(id, async () => pluginStorageGet(await readStorage(id), key));
}

function storageChange(id: string, change: (values: PluginStorageValues) => { ok: true; text: string; changed?: boolean } | { ok: false; error: string }): Promise<DesktopPluginDone> {
	const refusal = storageRefusal(id);
	if (refusal) return Promise.resolve({ ok: false, error: refusal });
	return storageTurn(id, async (): Promise<DesktopPluginDone> => {
		// Asked again: the plugin may have been switched off or removed while this waited its turn.
		const now = storageRefusal(id);
		if (now) return { ok: false, error: now };
		const next = change(await readStorage(id));
		if (!next.ok) return next;
		if (next.changed === false) return { ok: true };
		try {
			await writeStorage(id, next.text);
			return { ok: true };
		} catch (err) {
			log("plugins", `could not save data for ${id}: ${message(err)}`);
			return { ok: false, error: "The plugin's data could not be saved." };
		}
	});
}

/** The manifest's icon as a `data:` address, or null when there is none, it is too large or it is not an image. */
async function iconOf(id: string): Promise<string | null> {
	const row = findRow(rows, id);
	const icon = manifests.get(id)?.icon;
	if (!row || !icon) return null;
	const extension = icon.slice(icon.lastIndexOf(".") + 1).toLowerCase();
	if (!ICON_EXTENSIONS.includes(extension)) return null;
	const found = await fileInside(row.dir, icon);
	if (!found || found.size === 0 || found.size > ICON_MAX_BYTES) return null;
	try {
		const bytes = await fsp.readFile(found.file);
		if (bytes.length > ICON_MAX_BYTES) return null;
		return `data:${pluginContentType(extension).split(";")[0]};base64,${bytes.toString("base64")}`;
	} catch {
		return null;
	}
}

/** Show the plugins folder, or one plugin's folder, in Finder or Explorer. The page names a plugin, never a path. */
async function openFolder(id: string): Promise<DesktopPluginDone> {
	let dir: string;
	if (id) {
		const row = findRow(rows, id);
		if (!row) return { ok: false, error: "That plugin is not installed." };
		dir = row.dir;
	} else {
		dir = pluginsRoot();
		await fsp.mkdir(dir, { recursive: true }).catch(() => undefined);
	}
	const failed = await shell.openPath(dir);
	if (failed) {
		log("plugins", `could not open a plugin folder: ${failed}`);
		return { ok: false, error: "The folder could not be opened." };
	}
	return { ok: true };
}

/**
 * Tell the editor the list changed (`plugins.onChanged`), so it makes and
 * removes frames to match. Only the bundled editor's top frame is told (D15);
 * the message says nothing but "look again".
 */
function notifyChanged(): void {
	try {
		const win = deps?.window();
		if (!win || win.isDestroyed()) return;
		const frame = win.webContents.mainFrame;
		if (isPluginHostUrl(frame.url)) frame.send(CHANGED_CHANNEL);
	} catch {
		/* no page to tell */
	}
}

/** Run one change to the list, then tell the page, whether it went through or not (a refused enable can still switch a plugin off). */
async function changing<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await inTurn(work);
	} finally {
		notifyChanged();
	}
}

// ---------------------------------------------------------------- serving

function serving(id: string): { token: string; main: string } | null {
	const row = findRow(rows, id);
	const token = tokens.get(id);
	const manifest = manifests.get(id);
	if (!row?.enabled || !token || !manifest) return null;
	return { token, main: manifest.main ?? "" };
}

/** The file for a path inside a plugin's folder, with no link followed on the way. Null when there is none. */
async function fileInside(dir: string, relative: string): Promise<{ file: string; size: number } | null> {
	try {
		let at = await fsp.realpath(dir);
		const root = at;
		let stat = await fsp.lstat(at);
		for (const segment of relative.split("/")) {
			at = path.join(at, segment);
			if (!at.startsWith(root + path.sep)) return null;
			stat = await fsp.lstat(at);
			if (stat.isSymbolicLink()) return null;
		}
		return stat.isFile() ? { file: at, size: stat.size } : null;
	} catch {
		return null;
	}
}

/**
 * The app's own script for plugins, `public/sdk/v1.js`, answered at
 * `ae-plugin://<id>/sdk/v1.js`. In the installed app it is the copy inside
 * the bundled editor (`resources/server/public`, put there by
 * scripts/desktop/build-web.mjs and desktop/scripts/after-pack.cjs) and is
 * read once. From source it is the repo's file, read each time so an edit to
 * it shows on the next reload.
 */
let sdkCached: string | null = null;
function sdkFile(): string {
	if (app.isPackaged) return path.join(process.resourcesPath, "server", "public", "sdk", "v1.js");
	return path.resolve(__dirname, "..", "..", "public", "sdk", "v1.js");
}
async function sdkText(): Promise<string | null> {
	if (sdkCached !== null) return sdkCached;
	try {
		const text = await fsp.readFile(sdkFile(), "utf8");
		if (app.isPackaged) sdkCached = text;
		return text;
	} catch (err) {
		log("plugins", `the plugin SDK could not be read: ${message(err)}`);
		return null;
	}
}

async function answerScheme(request: Request): Promise<Response> {
	const answer = resolvePluginRequest({ url: request.url, method: request.method, serving, extensions: PLUGIN_FILE_EXTENSIONS });
	if (answer.kind === "refuse") return new Response(null, { status: answer.status, headers: pluginResponseHeaders() });
	const head = request.method.toUpperCase() === "HEAD";
	if (answer.kind === "sdk") {
		const sdk = await sdkText();
		if (sdk === null) return new Response(null, { status: 404, headers: pluginResponseHeaders() });
		return new Response(head ? null : sdk, { status: 200, headers: pluginResponseHeaders(pluginContentType("js")) });
	}
	const row = findRow(rows, answer.id);
	const found = row ? await fileInside(row.dir, answer.path) : null;
	if (!found) return new Response(null, { status: 404, headers: pluginResponseHeaders() });
	const headers = { ...pluginResponseHeaders(pluginContentType(answer.extension)), "accept-ranges": "bytes" };
	const range = parseByteRange(request.headers.get("range"), found.size);
	if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${found.size}` } });
	const start = range === "whole" ? 0 : range.start;
	const end = range === "whole" ? found.size - 1 : range.end;
	const sized = { ...headers, "content-length": String(Math.max(0, end - start + 1)) };
	if (range !== "whole") Object.assign(sized, { "content-range": `bytes ${start}-${end}/${found.size}` });
	const status = range === "whole" ? 200 : 206;
	if (head || found.size === 0) return new Response(null, { status, headers: sized });
	const body = Readable.toWeb(fs.createReadStream(found.file, { start, end })) as unknown as ReadableStream<Uint8Array>;
	return new Response(body, { status, headers: sized });
}

/**
 * Before the app is ready: make `ae-plugin:` a scheme Chromium treats like
 * https. Without `supportFetchAPI`, `corsEnabled` and `stream`, module
 * scripts, `import()` and fonts fail in the frame.
 */
export function registerPluginScheme(): void {
	protocol.registerSchemesAsPrivileged([
		{ scheme: PLUGIN_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
	]);
}

// ---------------------------------------------------------------- the locks

/** A frame's own id and those of the frames above it. A frame that is gone throws; what was read so far is kept. */
function chainOf(frame: WebFrameMain | null | undefined): number[] {
	const ids: number[] = [];
	try {
		for (let f = frame ?? null; f; f = f.parent) ids.push(f.frameTreeNodeId);
	} catch {
		/* disposed */
	}
	return ids;
}

function ownerOfFrame(frame: WebFrameMain | null | undefined): string | null {
	return book.ownerOf(chainOf(frame));
}

function baseOf(id: string | null): string | null {
	const token = id ? tokens.get(id) : undefined;
	return id && token ? pluginBaseUrl(id, token) : null;
}

function logRefusal(what: string): void {
	if (refusalsLogged >= REFUSALS_LOGGED_MAX) return;
	refusalsLogged++;
	log("plugins", what);
}

/**
 * The request lock, for `onBeforeRequest`, asked before any other rule there.
 * Null means the request has nothing to do with plugins and the app's other
 * rules decide.
 */
export function pluginRequestCheck(details: { url: string; resourceType: string; frame?: WebFrameMain | null }): { cancel: boolean } | null {
	const frame = details.frame ?? null;
	// A plugin frame is born when the bundled editor's top frame makes a frame for a plugin's document.
	if (frame && details.resourceType === "subFrame") {
		const target = parsePluginUrl(details.url);
		if (target?.kind === "file" && serving(target.id)?.token === target.token) {
			try {
				const parent = frame.parent;
				const born = (origin: string) => isPluginFrameBirth({ resourceType: details.resourceType, parentIsTop: parent?.parent === null, topUrl: parent?.url ?? "", bundledOrigin: origin });
				if (parent && (born(LOCAL_ORIGIN) || (livePluginsOn() && born(liveOrigin())))) {
					book.note(frame.frameTreeNodeId, target.id);
				}
			} catch {
				/* the frame is gone: nothing to record, and the request is refused below */
			}
		}
	}
	const owner = ownerOfFrame(frame);
	const verdict = pluginRequestVerdict({ url: details.url, resourceType: details.resourceType, owner, ownerBase: baseOf(owner) });
	if (verdict.action === "pass") return null;
	if (verdict.action === "allow") {
		// A frame's own document is asked for from the process of the page that made it; what the document loads comes from the plugin's.
		if (owner && frame && details.resourceType !== "subFrame" && details.resourceType !== "mainFrame") {
			const pid = pidOf(frame);
			if (pid > 0) lastPids.set(owner, pid);
		}
		return { cancel: false };
	}
	logRefusal(`refused a request${owner ? ` from ${owner}` : ""} for ${urlForLog(details.url)} (${verdict.why})`);
	return { cancel: true };
}

/**
 * The second lock, and the last layer against WebRTC, on the editor's window.
 * `will-frame-navigate` sees what `onBeforeRequest` does not (a `blob:` or
 * `data:` document). The WebRTC policy stops UDP that goes round the proxy
 * settings; the preload removes WebRTC from plugin frames altogether.
 */
export function lockPluginFrames(win: BrowserWindow): void {
	win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
	win.webContents.on("will-frame-navigate", (event) => {
		let frameOwner: string | null = null;
		let initiatorOwner: string | null = null;
		try {
			frameOwner = ownerOfFrame(event.frame);
			initiatorOwner = ownerOfFrame(event.initiator);
		} catch {
			/* a frame that is gone goes nowhere */
		}
		const verdict = pluginNavigationVerdict({ url: event.url, frameOwner, frameOwnerBase: baseOf(frameOwner), initiatorOwner });
		if (!verdict.cancel) return;
		event.preventDefault();
		logRefusal(`refused a navigation by ${frameOwner ?? initiatorOwner} to ${urlForLog(event.url)} (${verdict.why})`);
	});
}

/** Every frame of every page of the app. */
function allFrames(): WebFrameMain[] {
	return webContents.getAllWebContents().flatMap((contents) => {
		try {
			return contents.isDestroyed() ? [] : contents.mainFrame.framesInSubtree;
		} catch {
			return [];
		}
	});
}

function pidOf(frame: WebFrameMain): number {
	try {
		return frame.osProcessId;
	} catch {
		return 0;
	}
}

/**
 * End the process a plugin's frame lives in: the only thing that brings a
 * hung plugin back (a frame made again without this is put into the same
 * hung process). Refuses unless every frame in that process is a plugin's and
 * the process is one of this app's page renderers. The editor then makes new
 * frames for the plugins named in the answer.
 */
export function endPluginProcess(id: string): DesktopPluginEnded {
	const frames = allFrames();
	const editorPids = new Set(
		webContents.getAllWebContents().map((contents) => {
			try {
				return contents.mainFrame.osProcessId;
			} catch {
				return 0;
			}
		}),
	);
	editorPids.add(process.pid);
	// A frame whose document has not arrived yet still lives in the editor's process: not that one.
	const pids = new Set(frames.filter((frame) => ownerOfFrame(frame) === id).map(pidOf).filter((pid) => pid > 0 && !editorPids.has(pid)));
	const last = lastPids.get(id);
	if (last) pids.add(last);
	if (pids.size === 0) return { ended: false, plugins: [], why: "that plugin has no frame open" };
	const metrics = app.getAppMetrics();
	const ended = new Set<string>();
	let why = "";
	for (const pid of pids) {
		const verdict = endProcessVerdict({
			owners: frames.filter((frame) => pidOf(frame) === pid).map(ownerOfFrame),
			processType: metrics.find((metric) => metric.pid === pid)?.type ?? null,
			isEditorProcess: editorPids.has(pid),
			lastSeen: pid === last ? id : null,
		});
		if (!verdict.end) {
			why = verdict.why;
			continue;
		}
		try {
			process.kill(pid, "SIGKILL");
			for (const plugin of verdict.plugins) {
				ended.add(plugin);
				if (lastPids.get(plugin) === pid) lastPids.delete(plugin);
			}
		} catch (err) {
			why = message(err);
		}
	}
	log("plugins", ended.size ? `ended the process of ${[...ended].join(", ")}` : `did not end the process of ${id}: ${why}`);
	return ended.size ? { ended: true, plugins: [...ended].sort() } : { ended: false, plugins: [], why };
}

// ---------------------------------------------------------------- start-up and the bridge

/**
 * Once the app is ready and before a window opens: read the list, look at
 * every plugin's files again, and start answering `ae-plugin:` on the app's
 * session.
 */
export async function initPlugins(ses: Session): Promise<void> {
	ses.protocol.handle(PLUGIN_SCHEME, (request) =>
		answerScheme(request).catch((err) => {
			log("plugins", `could not answer for a plugin file: ${message(err)}`);
			return new Response(null, { status: 500, headers: pluginResponseHeaders() });
		}),
	);
	const engine = initPluginFetch({ plugin: fetchParty, secretOwner: pluginSecretOwner });
	servers = new ToolServerBook({
		party: serverParty,
		hasSecret: (id, name) => hasSecret(pluginSecretOwner(id), name),
		fetch: (id, request, own) => engine.fetch(id, request, own),
		changed: notifyChanged,
		log: (line) => log("plugins", line),
	});
	loadRegistry();
	loadBlocklist();
	for (const row of [...rows]) {
		// On the remembered block list: switched off before anything of it is served or asked.
		const listed = blockOf(row);
		if (listed && row.enabled) {
			const change = disableRow(rows, row.id, blockSentence(listed, row.source === "tool-server"));
			if (change.ok) rows = change.rows;
			log("plugins", `${row.id} is on the remembered block list and was switched off`);
		}
		const now = await recheck(row.id);
		if (now?.enabled) tokens.set(row.id, newToken());
	}
	// Again with the manifests read: a tool server is also known by its address.
	applyBlocklist();
	// A tool server that is on: its tools are listed in the background, and the window does not wait for it.
	for (const row of rows) if (row.enabled) refreshServer(row.id);
	if (rows.length) {
		saveRegistry();
		log("plugins", `${rows.length} installed, ${rows.filter((row) => row.enabled).length} switched on`);
	}
	app.on("before-quit", () => servers?.stop());
	// The start check is done. A page that is already up (there is none on a normal start) looks again.
	notifyChanged();
	startBlocklist();
	// Plugin files the app was started with, or handed while it was starting.
	started = true;
	for (const file of waitingFiles.splice(0)) void openNow(file);
	for (const link of waitingLinks.splice(0)) void openLinkNow(link);
}

// ---------------------------------------------------------------- a plugin file opened from outside

/** Files handed over before the list was read. */
const waitingFiles: string[] = [];
const waitingLinks: string[] = [];
let started = false;
/** What became of each opened file, until the editor's page has shown it (`plugins.takeOpened`). */
const openedResults: DesktopPluginOpened[] = [];
/** The same file twice in a moment (two events for one double-click) is opened once. */
const openedAt = new Map<string, number>();

/**
 * An `.aeplugin` file opened from outside the app: a double-click, `open`,
 * or the app started with it (main.ts). The file is added as "Add plugin…"
 * adds one, switched off; the Plugins tab then opens and says so. Anything
 * that is not a plugin file by its name is ignored.
 */
export function openPluginFile(file: string): void {
	if (!isPluginFilePath(file) || !path.isAbsolute(file)) return;
	const now = Date.now();
	if (now - (openedAt.get(file) ?? 0) < 2000) return;
	openedAt.set(file, now);
	if (!started) {
		if (waitingFiles.length < 8) waitingFiles.push(file);
		return;
	}
	void openNow(file);
}

/**
 * An install link opened from outside the app (lib/desktop/plugin-link.ts,
 * D38): a web page's Install button, or the app started by one (main.ts).
 * The file is downloaded and added switched off, like a file opened from
 * outside; a link that is not an install link is said to be broken.
 */
export function openPluginLink(value: string): void {
	const now = Date.now();
	if (now - (openedAt.get(value) ?? 0) < 2000) return;
	openedAt.set(value, now);
	if (!started) {
		if (waitingLinks.length < 4) waitingLinks.push(value);
		return;
	}
	void openLinkNow(value);
}

/**
 * Whether the person wants what an install link names downloaded. Any web page
 * can open the link, so it is asked before anything is fetched, in a dialog of
 * the app's own (D38: the plugin is still added switched off either way).
 */
async function confirmLink(link: PluginInstallLink): Promise<boolean> {
	if (TEST_APPROVE === "1" || TEST_APPROVE === "0") {
		log("plugins", `test switch: the install link question was answered by AE_DESKTOP_PLUGIN_APPROVE=${TEST_APPROVE}`);
		return TEST_APPROVE === "1";
	}
	const text = pluginLinkConfirmText(link);
	const options = { type: "question" as const, message: text.message, detail: text.detail, buttons: [...text.buttons], defaultId: 0, cancelId: 0 };
	const win = deps?.window();
	if (win && !win.isDestroyed()) {
		if (win.isMinimized()) win.restore();
		win.show();
	}
	app.focus({ steal: true });
	const answer = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
	return answer.response === 1;
}

/** A question about a link is open: another link meanwhile is ignored, so a page cannot pile them up. */
let askingAboutLink = false;

async function openLinkNow(value: string): Promise<void> {
	const link = parsePluginLink(value);
	if (link) {
		if (askingAboutLink) {
			log("plugins", "an install link arrived while another was being asked about: ignored");
			return;
		}
		askingAboutLink = true;
		let yes = false;
		try {
			yes = await confirmLink(link);
		} finally {
			askingAboutLink = false;
		}
		if (!yes) {
			log("plugins", `install link for ${urlForLog(link.url)}: the person said no; nothing downloaded`);
			return;
		}
	}
	let label = "link";
	if (link) {
		try {
			label = decodeURIComponent(new URL(link.url).pathname.split("/").filter(Boolean).pop() ?? "") || new URL(link.url).host;
		} catch {
			/* keep "link" */
		}
	}
	await reportOpened(label, link ? () => addPackageLink(link) : async () => ({ ok: false, error: pluginStatusFill("linkBroken") }));
}

async function openNow(file: string): Promise<void> {
	await reportOpened(path.basename(file), () => addPackageFile(file));
}

/** Add what was opened from outside, then tell the person, in the editor's Plugins tab or the app's own dialog. */
async function reportOpened(label: string, add: () => Promise<DesktopPluginResult>): Promise<void> {
	let result: DesktopPluginResult;
	try {
		result = await changing(add);
	} catch (err) {
		log("plugins", `an opened plugin could not be added: ${message(err)}`);
		result = { ok: false, error: pluginStatusFill("fileUnreadable") };
	}
	const name = label.slice(0, 200);
	const opened: DesktopPluginOpened = result.ok ? { ok: true, id: result.plugin.id, name: result.plugin.name, file: name } : { ok: false, error: result.error, file: name };
	log("plugins", `opened from outside: ${name}: ${result.ok ? "added, switched off" : result.error}`);
	const win = deps?.window();
	if (!win || win.isDestroyed()) {
		// No window yet (the app is starting) or none open: the editor's page shows it when it is up.
		if (openedResults.length < 16) openedResults.push(opened);
		return;
	}
	if (win.isMinimized()) win.restore();
	win.show();
	app.focus({ steal: true });
	let where = "";
	try {
		where = win.webContents.mainFrame.url;
	} catch {
		/* no page */
	}
	if (isOnOrigin(where, liveOrigin()) && !livePluginsOn()) {
		// An online window without plugins (D15, until the site asks for this app or an older one): said in a dialog of the app's own.
		const locale = await promptLocale();
		void dialog.showMessageBox(win, {
			type: opened.ok ? "info" : "warning",
			message: opened.ok ? pluginDialogText(locale, "openedTitle", { name: opened.name }) : pluginDialogText(locale, "openFailedTitle"),
			detail: opened.ok ? pluginDialogText(locale, "openedDetail") : opened.error,
			buttons: [pluginDialogText(locale, "ok")],
		});
		return;
	}
	if (openedResults.length < 16) openedResults.push(opened);
	// On the bundled editor: its page takes the result and opens the Plugins tab. A page still loading takes it when it starts.
	try {
		if (isPluginHostUrl(where)) win.webContents.mainFrame.send(OPENED_CHANNEL);
	} catch {
		/* no page to tell */
	}
}

/**
 * The bridge's `plugins.*` calls. They answer the top frame of the bundled
 * editor, and of the live site once it asks for this app or an older one
 * (`livePluginsOn`, stage P5): otherwise the live site gets "not allowed",
 * whatever its page does.
 */
export function registerPluginIpc(d: Deps): void {
	deps = d;
	const allowed = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
		if (!d.trustedSender(event)) return false;
		try {
			const frame = event.senderFrame;
			return Boolean(frame && frame.parent === null && isPluginHostUrl(frame.url));
		} catch {
			return false;
		}
	};
	const refused = { ok: false as const, error: "not allowed" };
	const text = (value: unknown): string => (typeof value === "string" ? value : "");

	ipcMain.handle("desktop:plugins-list", (event) => (allowed(event) ? rows.map(describe) : []));
	ipcMain.handle("desktop:plugins-add", (event) => (allowed(event) ? changing(addPackage) : refused));
	// A file dropped on the window. The path comes from the preload, which reads it off the dropped File itself
	// (`webUtils.getPathForFile`); the page's own script never names one. Checked like any other plugin file.
	ipcMain.handle("desktop:plugins-add-file", (event, file: unknown): DesktopPluginResult | Promise<DesktopPluginResult> => {
		if (!allowed(event)) return refused;
		if (!isPluginFilePath(file) || !path.isAbsolute(file)) return { ok: false, error: pluginStatusFill("fileDamaged") };
		log("plugins", `dropped on the window: ${path.basename(file).slice(0, 200)}`);
		return changing(() => addPackageFile(file));
	});
	ipcMain.handle("desktop:plugins-opened-take", (event): DesktopPluginOpened[] => (allowed(event) ? openedResults.splice(0) : []));
	ipcMain.handle("desktop:plugins-directory", (event): DesktopPluginDirectory | Promise<DesktopPluginDirectory> => (allowed(event) ? listDirectory() : refused));
	ipcMain.handle("desktop:plugins-install-from-directory", (event, id: unknown) => (allowed(event) ? changing(() => installFromDirectory(text(id))) : refused));
	ipcMain.handle("desktop:plugins-add-folder", (event) => (allowed(event) ? changing(addFolder) : refused));
	ipcMain.handle("desktop:plugins-enable", (event, id: unknown, on: unknown) => (allowed(event) ? changing(() => setEnabled(text(id), on !== false)) : refused));
	ipcMain.handle("desktop:plugins-revoke", (event, id: unknown, permission: unknown) => (allowed(event) ? changing(() => revoke(text(id), text(permission))) : refused));
	ipcMain.handle("desktop:plugins-remove", (event, id: unknown) => (allowed(event) ? changing(() => remove(text(id))) : refused));
	ipcMain.handle("desktop:plugins-reload", (event, id: unknown) => (allowed(event) ? changing(() => reload(text(id))) : refused));
	ipcMain.handle("desktop:plugins-frame-url", (event, id: unknown) => (allowed(event) ? frameUrl(text(id)) : refused));
	ipcMain.handle("desktop:plugins-end-process", (event, id: unknown): DesktopPluginEnded => {
		if (!allowed(event)) return { ended: false, plugins: [], why: "not allowed" };
		return endPluginProcess(text(id));
	});
	// A plugin's own saved data. The broker in the page asks on a plugin's behalf; the plugin is checked again here.
	ipcMain.handle("desktop:plugins-storage-get", (event, id: unknown, key: unknown) => (allowed(event) ? storageGet(text(id), key) : refused));
	ipcMain.handle("desktop:plugins-storage-set", (event, id: unknown, key: unknown, value: unknown) =>
		allowed(event) ? storageChange(text(id), (values) => pluginStorageSet(values, key, value)) : refused,
	);
	ipcMain.handle("desktop:plugins-storage-delete", (event, id: unknown, key: unknown) =>
		allowed(event) ? storageChange(text(id), (values) => pluginStorageDelete(values, key)) : refused,
	);
	// The network and keys. The broker asks on a plugin's behalf; what the plugin may reach and use is decided
	// here from this process's own list (`fetchParty`), so a call made by hand over the bridge meets the same refusals.
	const noRequest: PluginFetchFailure = { ok: false, code: "refused", error: "not allowed" };
	const engine = () => pluginFetchEngine();
	ipcMain.handle("desktop:plugins-fetch", (event, id: unknown, request: unknown) => (allowed(event) ? (engine()?.fetch(text(id), request) ?? noRequest) : noRequest));
	ipcMain.handle("desktop:plugins-download", (event, id: unknown, request: unknown) => (allowed(event) ? (engine()?.download(text(id), request) ?? noRequest) : noRequest));
	ipcMain.handle("desktop:plugins-file-open", (event, id: unknown, file: unknown) => (allowed(event) ? (engine()?.openFile(text(id), file) ?? noRequest) : noRequest));
	ipcMain.handle("desktop:plugins-file-write", (event, id: unknown, token: unknown, chunk: unknown) =>
		allowed(event) ? (engine()?.writeFile(text(id), token, chunk) ?? noRequest) : noRequest,
	);
	ipcMain.handle("desktop:plugins-file-read", (event, id: unknown, token: unknown, offset: unknown, length: unknown) =>
		allowed(event) ? (engine()?.readFile(text(id), token, offset, length) ?? noRequest) : noRequest,
	);
	ipcMain.handle("desktop:plugins-file-close", (event, id: unknown, token: unknown) => (allowed(event) ? (engine()?.closeFile(text(id), token) ?? noRequest) : noRequest));
	// There is no call that reads a key: `has` says whether one is saved, `ask` opens this process's own window.
	ipcMain.handle("desktop:plugins-secret-has", (event, id: unknown, name: unknown) => (allowed(event) ? secretHas(text(id), text(name)) : refused));
	ipcMain.handle("desktop:plugins-secret-ask", (event, id: unknown, name: unknown) => (allowed(event) ? secretAsk(text(id), text(name)) : refused));
	ipcMain.handle("desktop:plugins-secret-delete", (event, id: unknown, name: unknown) => (allowed(event) ? secretDelete(text(id), text(name)) : refused));
	ipcMain.handle("desktop:plugins-add-server", (event, input: unknown) => (allowed(event) ? changing(() => addServer(input)) : refused));
	ipcMain.handle("desktop:plugins-server-call", (event, id: unknown, tool: unknown, args: unknown): DesktopToolServerCall | Promise<DesktopToolServerCall> =>
		allowed(event) && servers ? servers.call(text(id), tool, args) : refused,
	);
	ipcMain.handle("desktop:plugins-open-folder", (event, id: unknown) => (allowed(event) ? openFolder(text(id)) : refused));
	ipcMain.handle("desktop:plugins-icon", (event, id: unknown) => (allowed(event) ? iconOf(text(id)) : null));
	// The preload of a frame that cannot tell for itself asks whether it is inside a plugin's frame
	// (desktop/src/preload.ts). Any frame may ask; the answer is only ever about the asker.
	ipcMain.on("desktop:plugins-in-frame", (event) => {
		try {
			event.returnValue = ownerOfFrame(event.senderFrame) !== null;
		} catch {
			event.returnValue = false;
		}
	});
}
