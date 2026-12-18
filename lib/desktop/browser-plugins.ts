/**
 * Plugins in a browser page: the editor published as a Claude artifact
 * (scripts/artifact/build.mjs), and a site's own web editor when its owner
 * switched them on. Neither has
 * a desktop app to keep them.
 * The same `DesktopPlugins` shape the app gives (lib/desktop/bridge.ts,
 * desktop/src/plugins.ts), so the broker (packages/actioneditor-editor/
 * services/plugins/broker.ts) and Settings → Plugins work unchanged.
 *
 * - A plugin is added from an `.aeplugin` file or a folder the person picks.
 *   Its files, the list and each plugin's saved values live in this browser's
 *   IndexedDB, for this page only. Nothing is sent anywhere.
 * - It is added switched off. Switching it on shows a prompt in the page with
 *   the same words as the app's own (lib/desktop/plugin-prompt.ts).
 * - Its frame is a `blob:` page made from its files: its scripts and styles
 *   are put inline, its other files become `data:` addresses, and the SDK
 *   (public/sdk/v1.js) is put in where it asks for `/sdk/v1.js`. The broker
 *   loads that page in `<iframe sandbox="allow-scripts">`, so it has no
 *   origin, no storage and no way into the editor; the page's own policy and
 *   a stricter one in the plugin's page keep it off the network.
 * - What needs the app is refused when the plugin is added: requests to other
 *   sites, keys, the local model and tool servers.
 *
 * On a site's page it also reads the site's directory and installs from it
 * (the file must have the sha256 the directory names), and holds off what
 * the site's plugin policy (D34) or a block list does not allow, as the
 * desktop app does. A frame on a site's page sits in a holder that keeps it
 * from navigating anywhere but a `blob:` page (services/plugins/broker.ts,
 * `mountHeld`).
 *
 * A cloud render machine's page (/worker) keeps plugins the same way, in its
 * own store, but adds them only by `installForCloudRender`: the plugins the
 * site's owner approved for cloud render, each at the approved version with
 * the approved file, switched on with the drawing grants and no others
 * (CLOUD_RENDER_PLUGIN_PERMISSIONS, ./plugin-permission-sets.ts).
 *
 * Switched on only where the page says so (lib/desktop/browser-plugins-switch.ts).
 */
import { PROJECT_HOME } from "../site/project-home";
import JSZip from "jszip";
import type {
	DesktopPluginDirectory,
	DesktopPluginDone,
	DesktopPluginEnded,
	DesktopPluginFrameUrl,
	DesktopPluginInfo,
	DesktopPluginResult,
	DesktopPlugins,
	DesktopPluginStorageGet,
} from "./bridge";
import { DEFAULT_LOCALE, isLocale, type Locale } from "../i18n/locales";
import {
	isSafePluginPath,
	PLUGIN_MANIFEST_FILE,
	PLUGIN_MANIFEST_MAX_BYTES,
	type PluginManifest,
	type PluginPermission,
	parsePluginManifestText,
	pluginClipKindId,
	pluginPathExtension,
	shortPluginId,
} from "./plugin-manifest";
import { PLUGIN_ALLOW_UNKNOWN, type PluginAllowPolicy, pluginAllowedOn, pluginAllowFromManifest, pluginRenderAnywhereFromManifest, pluginWebRtcRemovedInManifest } from "./plugin-allow";
import { PLUGIN_BLOCKLIST_MAX_BYTES, PLUGIN_BLOCKLIST_PATH, PLUGIN_SITE_BLOCKLIST_PATH, type PluginBlocklist, parsePluginBlocklist, pluginBlockFor } from "./plugin-blocklist";
import { isActionEditorSite } from "./plugin-link";
import { askInPage } from "./page-dialog";
import { isPluginAccountPermission } from "./plugin-account";
import { pluginPromptText } from "./plugin-prompt";
import { pluginStatusFill } from "./plugin-status-text";
import { PLUGIN_DIRECTORY_MAX_BYTES, PLUGIN_DIRECTORY_PATH, parsePluginDirectory, pluginDownloadPath } from "../site/plugin-directory";
import { CLOUD_RENDER_OFF, type CloudRenderPlugin, type CloudRenderRule, cloudRenderRuleFromManifest, isApprovedForCloudRender } from "../site/plugin-cloud-render";
import { BROWSER_PLUGIN_PERMISSIONS, cloudRenderCanDraw, cloudRenderGrants, drawingGrants } from "./plugin-permission-sets";
import { type PluginStorageValues, pluginStorageDelete, pluginStorageGet, pluginStorageSet } from "./plugin-storage";

import { browserPluginsOn, browserPluginsOnSite, cloudRenderPluginsPage } from "./browser-plugins-switch";

export { browserPluginsOn };

/**
 * What a plugin may ask for in a browser. The others need the desktop app.
 * The list is BROWSER_PLUGIN_PERMISSIONS in ./plugin-permission-sets.ts, the
 * one file that holds every such list. A new permission left out there makes
 * every plugin that asks for it "need the desktop app" in a browser.
 *
 * `ai.backend` is left out on purpose. A plugin here has no network
 * permission, so it could only answer from code in its own frame, and the
 * frame's "no network" rule is not complete in a browser (the WebRTC note on
 * FRAME_POLICY below): what a person asks the AI could leave without any
 * prompt having named a place. In the desktop app the main process makes every
 * request, so "goes to this plugin" means the places its permissions name.
 */
const BROWSER_PERMISSIONS: ReadonlySet<string> = new Set(BROWSER_PLUGIN_PERMISSIONS);

/**
 * What a plugin kept by this page may ask for. On a site's own editor also the
 * `account.*` family (stage P5, D41): the account is the one signed in there.
 * The artifact's editor has no account, so it keeps the shorter list.
 */
function browserAllows(permission: string): boolean {
	return BROWSER_PERMISSIONS.has(permission) || (browserPluginsOnSite() && isPluginAccountPermission(permission));
}
const MAX_PACKED = 20 * 1024 * 1024;
const MAX_UNPACKED = 50 * 1024 * 1024;
const MAX_FILES = 500;
const TYPES: Record<string, string> = {
	html: "text/html",
	js: "text/javascript",
	mjs: "text/javascript",
	css: "text/css",
	json: "application/json",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	wasm: "application/wasm",
	txt: "text/plain",
	md: "text/markdown",
	map: "application/json",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	webm: "video/webm",
	wav: "audio/wav",
};
/** Kept in the plugin's own page on top of the editor page's policy: inline code only, no network, no frames. */
const FRAME_POLICY = [
	"default-src 'none'",
	"script-src 'unsafe-inline' 'wasm-unsafe-eval'",
	"style-src 'unsafe-inline'",
	"img-src data: blob:",
	"media-src data: blob:",
	"font-src data:",
	"worker-src blob:",
	"connect-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	// Peer connections are outside every other rule here. Kept for browsers that come to enforce it:
	// Chrome 158 ignores it, from a header as from a <meta> (tested 2026-12-07). Until then a plugin
	// in a browser can open a WebRTC connection, and through it send data out (a TURN server's
	// username is enough). The owner accepted that on 2026-12-07.
	"webrtc 'block'",
].join("; ");

/**
 * The policy of the holder a site's page keeps each plugin frame in
 * (services/plugins/broker.ts, `mountHeld`). Chrome gives the plugin's page
 * the holder's policy as well as its own, the holder having started its
 * frame's first page, so it is the plugin page's own rules plus one: the
 * holder's frame may show `blob:` pages and nothing else. Nothing but the
 * page's own text is ever in a holder, so its inline relay script is safe.
 */
export const PLUGIN_HOLDER_POLICY = `${FRAME_POLICY}; frame-src blob:`;

interface Row {
	id: string;
	version: string;
	hash: string;
	enabled: boolean;
	grants: string[];
	source: "package" | "folder";
	installedAt: string;
	lastError: string | null;
	manifest: PluginManifest;
	/** Installed from this site's directory (stage P4): the download, the site and the file's sha256. Absent for a picked file or folder. */
	origin?: { url: string; site: string; sha256: string };
}
type Files = Record<string, Uint8Array>;

// ---------------------------------------------------------------- storage

let opening: Promise<IDBDatabase> | null = null;
let dbName = "ae-browser-plugins";

/**
 * A livestream player page keeps its plugins apart from the editor's
 * (packages/actioneditor-editor/services/plugins/player.ts): what it adds by
 * itself, to draw a template's clips, never shows up switched on in the
 * editor of the same browser, where a person approves each plugin. Call
 * before anything is read.
 */
export function selectPlayerPluginStore(): void {
	// A cloud render page has its own store and never a player's.
	if (!opening && !cloudRenderPluginsPage()) dbName = PLAYER_STORE;
}
const PLAYER_STORE = "ae-player-plugins";
/** A cloud render machine's page: only what `installForCloudRender` adds is ever in it. */
const CLOUD_RENDER_STORE = "ae-cloud-render-plugins";

function db(): Promise<IDBDatabase> {
	// Whatever asks first on a cloud render page, it gets that page's own store.
	if (!opening && cloudRenderPluginsPage()) dbName = CLOUD_RENDER_STORE;
	opening ??= new Promise((resolve, reject) => {
		const req = indexedDB.open(dbName, 1);
		req.onupgradeneeded = () => {
			for (const name of ["rows", "files", "values"]) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => {
			opening = null;
			reject(req.error ?? new Error("This browser keeps no data for this page."));
		};
	});
	return opening;
}
async function tx<T>(store: string, mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest | undefined): Promise<T> {
	const d = await db();
	return new Promise((resolve, reject) => {
		const t = d.transaction(store, mode);
		const req = work(t.objectStore(store));
		t.oncomplete = () => resolve((req?.result as T) ?? (undefined as T));
		t.onerror = () => reject(t.error ?? new Error("Saving in this browser failed."));
	});
}
const getRows = async () => ((await tx<Row[]>("rows", "readonly", (s) => s.getAll())) ?? []).sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
const getRow = (id: string) => tx<Row | undefined>("rows", "readonly", (s) => s.get(id));
const putRow = (row: Row) => tx<void>("rows", "readwrite", (s) => s.put(row, row.id));

// ---------------------------------------------------------------- the list

const listeners = new Set<() => void>();
function changed(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is its own */
		}
	}
}

function describe(row: Row, hold: Hold | null = null, removeWebRtc = false): DesktopPluginInfo {
	const m = row.manifest;
	return {
		browserNetwork: removeWebRtc ? "webrtc-removed" : "webrtc-open",
		...(row.origin ? { origin: { url: row.origin.url, site: row.origin.site } } : {}),
		...(hold ? { blocked: hold } : {}),
		id: row.id,
		shortId: shortPluginId(row.id),
		name: m.name,
		version: m.version,
		author: m.author,
		...(m.description ? { description: m.description } : {}),
		source: row.source,
		enabled: row.enabled,
		permissions: [...m.permissions],
		grants: [...row.grants],
		lastError: row.lastError,
		hasPage: Boolean(m.main),
		contributes: m.contributes,
		secrets: [],
	};
}

// ---------------------------------------------------------------- adding

function pick(folder: boolean): Promise<File[] | null> {
	return new Promise((resolve) => {
		const input = document.createElement("input");
		input.type = "file";
		if (folder) input.setAttribute("webkitdirectory", "");
		else input.accept = ".aeplugin,.zip";
		input.style.display = "none";
		let done = false;
		const finish = (files: File[] | null) => {
			if (done) return;
			done = true;
			input.remove();
			resolve(files);
		};
		input.addEventListener("change", () => finish(input.files?.length ? Array.from(input.files) : null));
		input.addEventListener("cancel", () => finish(null));
		document.body.append(input);
		input.click();
	});
}

async function unzip(file: File): Promise<Files | string> {
	if (file.size > MAX_PACKED) return "The plugin file is larger than 20 MB.";
	let zip: JSZip;
	try {
		zip = await JSZip.loadAsync(await file.arrayBuffer());
	} catch {
		return "This is not a plugin file: it could not be opened as one.";
	}
	const files: Files = {};
	let total = 0;
	const entries = Object.values(zip.files).filter((entry) => !entry.dir);
	if (entries.length > MAX_FILES) return "The plugin has more than 500 files.";
	for (const entry of entries) {
		const bytes = await entry.async("uint8array");
		total += bytes.length;
		if (total > MAX_UNPACKED) return "The plugin's files add up to more than 50 MB.";
		files[entry.name] = bytes;
	}
	return files;
}

async function readFolder(list: File[]): Promise<Files | string> {
	if (list.length > MAX_FILES) return "The folder has more than 500 files.";
	const files: Files = {};
	let total = 0;
	for (const file of list) {
		// "my-plugin/main.js": the picked folder's own name comes first.
		const path = (file.webkitRelativePath || file.name).split("/").slice(1).join("/") || file.name;
		if (path.split("/").some((part) => part.startsWith("."))) continue;
		total += file.size;
		if (total > MAX_UNPACKED) return "The folder's files add up to more than 50 MB.";
		files[path] = new Uint8Array(await file.arrayBuffer());
	}
	return files;
}

async function hashFiles(files: Files): Promise<string> {
	const parts: BlobPart[] = [];
	for (const path of Object.keys(files).sort()) parts.push(path, "\0", files[path] as Uint8Array<ArrayBuffer>, "\0");
	const digest = await crypto.subtle.digest("SHA-256", await new Blob(parts).arrayBuffer());
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Checks the files as the app does, then keeps them, switched off. */
async function install(found: Files | string, source: Row["source"], origin?: Row["origin"], cloudRender = false): Promise<DesktopPluginResult> {
	if (typeof found === "string") return { ok: false, error: found };
	for (const path of Object.keys(found)) {
		if (!isSafePluginPath(path)) return { ok: false, error: `The plugin has a file at a path it may not use: ${path}` };
		if (!TYPES[pluginPathExtension(path)]) return { ok: false, error: `The plugin has a kind of file a plugin may not hold: ${path}` };
	}
	const manifestBytes = found[PLUGIN_MANIFEST_FILE];
	if (!manifestBytes) return { ok: false, error: "This is not a plugin: it has no plugin.json at its top." };
	if (manifestBytes.length > PLUGIN_MANIFEST_MAX_BYTES) return { ok: false, error: "plugin.json is too large to be a plugin's description." };
	const parsed = parsePluginManifestText(new TextDecoder().decode(manifestBytes));
	if (!parsed.ok) return parsed;
	const manifest = parsed.manifest;
	// A cloud render keeps a plugin that asks for more, and never gives it more than the drawing
	// grants (`cloudRenderGrants`): what it asked for besides is not refused, it is simply not given.
	const needsApp = cloudRender ? [] : manifest.permissions.filter((p) => !browserAllows(p));
	if (cloudRender && !cloudRenderCanDraw(manifest.permissions)) return { ok: false, error: `${manifest.name} draws no clips, so a cloud render has no use for it.` };
	if (!cloudRender && (needsApp.length || manifest.secrets.length || manifest.contributes.mcpServers?.length)) {
		return { ok: false, error: `${manifest.name} needs the desktop app: it asks for ${needsApp.length ? needsApp.join(", ") : "keys or a tool server"}, which a plugin in a browser cannot have.` };
	}
	if (manifest.main && !found[manifest.main]) return { ok: false, error: `The plugin's page, ${manifest.main}, is not in its files.` };
	const hash = await hashFiles(found);
	const before = await getRow(manifest.id);
	const row: Row = {
		id: manifest.id,
		version: manifest.version,
		hash,
		enabled: false,
		grants: [],
		source,
		installedAt: new Date().toISOString(),
		lastError: before && before.hash !== hash ? "Its files changed. Switch it on again to approve them as they are now." : null,
		manifest,
		...(origin ? { origin } : {}),
	};
	await tx<void>("files", "readwrite", (s) => s.put(found, row.id));
	await putRow(row);
	pages.delete(row.id);
	changed();
	const state = await siteState();
	return { ok: true, plugin: describe(row, holdOf(row, state), state?.removeWebRtc === true) };
}

// ---------------------------------------------------------------- a site's directory, block lists and policy

/**
 * On a site's own web editor (stage P4, `browserPluginsOnSite`): the site's
 * plugin policy (D34) and block lists, as the desktop app keeps them. Read on
 * this page's origin, and Action Editor's list from actioneditor.com, at most
 * every ten minutes. What cannot be read leaves what was read last; before
 * anything was read, nothing is held.
 */
interface SiteState {
	policy: PluginAllowPolicy;
	/** The owner asked that WebRTC be taken out of plugin pages (`pluginBrowserWebRtc`). */
	removeWebRtc: boolean;
	/** The owner asked that every clip render anywhere (`pluginRenderAnywhere`): no plugin draws clips here. */
	renderAnywhere: boolean;
	/** The owner's rule for plugins in cloud renders (`plugins.cloudRender`). Off until a manifest says otherwise. */
	cloudRender: CloudRenderRule;
	ours: PluginBlocklist | null;
	site: PluginBlocklist | null;
}
type Hold = { reason: string; site?: string; notAllowed?: boolean };

const SITE_STATE_MS = 10 * 60 * 1000;
const OUR_BLOCKLIST_URL = `${PROJECT_HOME}${PLUGIN_BLOCKLIST_PATH}`;
let siteRead: { at: number; state: SiteState } | null = null;
let siteReading: Promise<SiteState | null> | null = null;

async function readText(url: string, max: number, credentials: RequestCredentials): Promise<string | null> {
	try {
		const res = await fetch(url, { cache: "no-store", credentials, redirect: "follow", signal: AbortSignal.timeout(10_000) });
		if (!res.ok) return null;
		const text = await res.text();
		return text.length <= max ? text : null;
	} catch {
		return null;
	}
}

function siteState(): Promise<SiteState | null> {
	if (!browserPluginsOnSite()) return Promise.resolve(null);
	if (siteRead && Date.now() - siteRead.at < SITE_STATE_MS) return Promise.resolve(siteRead.state);
	siteReading ??= (async () => {
		const ourUrl = isActionEditorSite(location.origin) ? PLUGIN_BLOCKLIST_PATH : OUR_BLOCKLIST_URL;
		const [manifest, own, ours] = await Promise.all([
			readText("/.well-known/action-editor", 256 * 1024, "omit"),
			readText(PLUGIN_SITE_BLOCKLIST_PATH, PLUGIN_BLOCKLIST_MAX_BYTES, "omit"),
			readText(ourUrl, PLUGIN_BLOCKLIST_MAX_BYTES, "omit"),
		]);
		const list = (text: string | null, before: PluginBlocklist | null) => {
			if (text === null) return before;
			const parsed = parsePluginBlocklist(text);
			return parsed.ok ? parsed.list : before;
		};
		const before = siteRead?.state;
		const state: SiteState = {
			policy: (manifest !== null ? pluginAllowFromManifest(manifest) : null) ?? before?.policy ?? PLUGIN_ALLOW_UNKNOWN,
			removeWebRtc: (manifest !== null ? pluginWebRtcRemovedInManifest(manifest) : null) ?? before?.removeWebRtc ?? false,
			renderAnywhere: (manifest !== null ? pluginRenderAnywhereFromManifest(manifest) : null) ?? before?.renderAnywhere ?? false,
			cloudRender: (manifest !== null ? cloudRenderRuleFromManifest(manifest) : null) ?? before?.cloudRender ?? CLOUD_RENDER_OFF,
			site: list(own, before?.site ?? null),
			ours: list(ours, before?.ours ?? null),
		};
		// Pages already made with the other choice are made again on their next start.
		if (before && before.removeWebRtc !== state.removeWebRtc) {
			for (const page of pages.values()) URL.revokeObjectURL(page);
			pages.clear();
		}
		siteRead = { at: Date.now(), state };
		return state;
	})().finally(() => {
		siteReading = null;
	});
	return siteReading;
}

/** What holds a plugin off on this site: a block list, or the site's policy. Null when it may run. */
function holdOf(row: Row, state: SiteState | null): Hold | null {
	if (!state) return null;
	const site = row.origin?.site ?? null;
	const block = pluginBlockFor(state.ours, state.site ? new Map([[location.origin, state.site]]) : new Map(), {
		id: row.id,
		hashes: [row.hash, row.origin?.sha256],
		addresses: [],
		site,
	});
	if (block) return { reason: block.entry.reason, ...(block.site ? { site: location.host } : {}) };
	if (!pluginAllowedOn(state.policy, location.origin, { source: row.source, site })) return { reason: "", site: location.host, notAllowed: true };
	return null;
}

function holdSentence(hold: Hold): string {
	if (hold.notAllowed) return pluginStatusFill("notAllowedRefused", { site: hold.site ?? location.host });
	return hold.site ? pluginStatusFill("blockedBySiteRefused", { site: hold.site }) : pluginStatusFill("blockedPluginRefused");
}

/** Switch off what a list or the policy now holds. */
async function applyHolds(rows: Row[], state: SiteState | null): Promise<void> {
	for (const row of rows) {
		const hold = holdOf(row, state);
		if (hold && row.enabled) {
			await putRow({ ...row, enabled: false, lastError: holdSentence(hold) });
			changed();
		}
	}
}

async function readSiteDirectory() {
	const text = await readText(PLUGIN_DIRECTORY_PATH, PLUGIN_DIRECTORY_MAX_BYTES, "omit");
	return text === null ? null : parsePluginDirectory(text, location.origin);
}

async function siteDirectory(): Promise<DesktopPluginDirectory> {
	const parsed = await readSiteDirectory();
	if (!parsed?.ok) return { ok: false, error: "directory" };
	const rows = await getRows();
	return {
		ok: true,
		site: parsed.directory.site,
		plugins: parsed.directory.plugins
			// What needs the desktop app is not offered here (D35): it could not be added.
			.filter((entry) => entry.permissions.every((p) => browserAllows(p)))
			.map((entry) => ({
				id: entry.id,
				name: entry.name,
				author: entry.author,
				description: entry.description,
				version: entry.version,
				permissions: [...entry.permissions],
				sizeBytes: entry.sizeBytes,
				installedVersion: rows.find((r) => r.id === entry.id)?.version ?? null,
			})),
	};
}

/** Install one entry by its id: the directory is read again, and the file must have the sha256 it names. */
async function installFromSiteDirectory(id: string): Promise<DesktopPluginResult> {
	const parsed = await readSiteDirectory();
	if (!parsed?.ok) return { ok: false, error: "directory" };
	const entry = parsed.directory.plugins.find((p) => p.id === id);
	if (!entry) return { ok: false, error: pluginStatusFill("linkBroken") };
	if (entry.sizeBytes > MAX_PACKED) return { ok: false, error: "The plugin file is larger than 20 MB." };
	let bytes: Uint8Array;
	try {
		const res = await fetch(entry.download, { credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(60_000) });
		if (!res.ok) throw new Error(String(res.status));
		bytes = new Uint8Array(await res.arrayBuffer());
	} catch {
		return { ok: false, error: pluginStatusFill("downloadFailed") };
	}
	if (bytes.length > MAX_PACKED) return { ok: false, error: "The plugin file is larger than 20 MB." };
	const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))].map((b) => b.toString(16).padStart(2, "0")).join("");
	if (digest !== entry.sha256) return { ok: false, error: pluginStatusFill("downloadMismatch") };
	const found = await unzip(new File([bytes as Uint8Array<ArrayBuffer>], `${entry.id}.aeplugin`));
	if (typeof found !== "string") {
		const manifest = found[PLUGIN_MANIFEST_FILE];
		const named = manifest ? parsePluginManifestText(new TextDecoder().decode(manifest)) : null;
		if (named?.ok && (named.manifest.id !== entry.id || named.manifest.version !== entry.version)) return { ok: false, error: pluginStatusFill("downloadMismatch") };
	}
	return install(found, "package", { url: entry.download, site: location.origin, sha256: digest });
}

// ---------------------------------------------------------------- a player's clip kinds

/**
 * What a player gives a plugin of the site's directory: of the drawing grants
 * (DRAWING_PLUGIN_PERMISSIONS, ./plugin-permission-sets.ts), those its entry
 * asks for. `clips.kinds` is the one thing it may do: draw its own clips.
 * `editor.presets` is the one thing it may add: data the host itself reads and
 * draws with (a caption look, an animation, a transition, a font, from
 * plugin.json); it opens no call, so it lets the plugin's page do nothing more.
 * `clipKindsOnly` in packages/actioneditor-editor/services/plugins/broker.ts
 * narrows the desktop app's plugins to the same grants; the two change together
 * (the seam's header is services/plugins/player.ts).
 */
function playerGrants(permissions: readonly string[]): PluginPermission[] {
	return drawingGrants(permissions);
}

/**
 * For a livestream player on a site's page (the OBS Browser Source): add,
 * from this site's own directory, the plugins that draw these clip kinds (or
 * that added the transitions and animations these ids name: every id a plugin
 * adds starts with the same `plugin-<id>/`), and switch them on to draw, to
 * add that data, and nothing else.
 *
 * Nobody is there to answer a prompt, so this stands on what was already
 * decided: the owner switched plugins on for the site's pages and approved
 * the plugin into the directory, the file has the sha256 the directory names,
 * and the account put the clip in its template. The plugin gets the
 * `clips.kinds` grant (it is handed a clip's settings, a time and a size, and
 * answers with a picture), in the same sandboxed page as anywhere else, and
 * `editor.presets` when its entry asks for it (data the host draws with; no
 * call is opened by it). Never any other grant. A block list, the site's policy or `renderAnywhere` still holds it
 * off. Kept in the player's own store (`selectPlayerPluginStore`).
 *
 * Resolves when the list is as it will be; what could not be added is left
 * out, and the clip stays a labelled box.
 */
export function installForClipKinds(kindIds: readonly string[]): Promise<void> {
	// One at a time: two templates read together may name the same plugin.
	const run = addingForClipKinds.then(() => addForClipKinds(kindIds));
	addingForClipKinds = run.catch(() => undefined);
	return run;
}
let addingForClipKinds: Promise<void> = Promise.resolve();

async function addForClipKinds(kindIds: readonly string[]): Promise<void> {
	if (!browserPluginsOnSite() || dbName !== PLAYER_STORE || kindIds.length === 0) return;
	const state = await siteState();
	if (state?.renderAnywhere) return;
	const parsed = await readSiteDirectory();
	if (!parsed?.ok) return;
	for (const entry of parsed.directory.plugins) {
		const prefix = pluginClipKindId(entry.id, "");
		if (!kindIds.some((kind) => kind.startsWith(prefix))) continue;
		const grants = playerGrants(entry.permissions);
		if (grants.length === 0 || !entry.permissions.every((p) => browserAllows(p))) continue;
		let row = await getRow(entry.id);
		if (!row || row.version !== entry.version) {
			const added = await installFromSiteDirectory(entry.id);
			if (!added.ok) continue;
			row = await getRow(entry.id);
		}
		if (!row || holdOf(row, state)) continue;
		if (row.enabled && row.grants.length === grants.length && grants.every((grant) => row.grants.includes(grant))) continue;
		await putRow({ ...row, enabled: true, grants, lastError: null });
		changed();
	}
}

// ---------------------------------------------------------------- a cloud render's plugins

/** What `installForCloudRender` found: the plugins it switched on, and why each other needed one is not. */
export interface CloudRenderInstall {
	/** False where this page is not a cloud render page, or the owner's switch is off. */
	on: boolean;
	started: { id: string; version: string }[];
	skipped: { id: string; why: string }[];
}

/**
 * For the page a cloud render machine opens (/worker): add the plugins that
 * draw these clip kinds, and only the ones the site's owner approved for cloud
 * render (`plugins.cloudRender` in the site's manifest, read again at most
 * every ten minutes), each at the approved version.
 *
 * Nobody is there to answer a prompt, so this stands on the owner's approval
 * alone, and holds to it exactly:
 * - the file is fetched from this site's own directory route for that version
 *   (`pluginDownloadPath`, same origin as this page) and must have the sha256
 *   the approval names; its plugin.json must name the same id and version;
 * - the plugin is switched on with `cloudRenderGrants` of what it declares
 *   (CLOUD_RENDER_PLUGIN_PERMISSIONS, ./plugin-permission-sets.ts) and nothing
 *   else it declares: no account, network, storage, AI, tool server or
 *   interface permission is ever given here;
 * - it runs in the same sandboxed page, under the same policy, as anywhere;
 * - a block list still holds it off, and the directory refuses the download
 *   of a blocked plugin or a version that is no longer approved;
 * - whatever is in this page's store and is not approved now (the owner
 *   removed it, changed its version, or switched cloud render off) is switched
 *   off first, whichever kinds were asked for.
 *
 * Never rejects. What could not be added is left out and named in `skipped`;
 * the export then refuses the template as one with a clip it cannot draw.
 */
export function installForCloudRender(kindIds: readonly string[]): Promise<CloudRenderInstall> {
	const run = addingForCloudRender.then(() => addForCloudRender(kindIds)).catch((err): CloudRenderInstall => ({ on: false, started: [], skipped: [{ id: "", why: err instanceof Error ? err.message : String(err) }] }));
	addingForCloudRender = run;
	return run;
}
let addingForCloudRender: Promise<unknown> = Promise.resolve();

function approvedRow(rule: CloudRenderRule, row: Row): boolean {
	return row.source === "package" && !!row.origin && isApprovedForCloudRender(rule, { id: row.id, version: row.version, sha256: row.origin.sha256 });
}

async function addForCloudRender(kindIds: readonly string[]): Promise<CloudRenderInstall> {
	const out: CloudRenderInstall = { on: false, started: [], skipped: [] };
	if (!cloudRenderPluginsPage() || !browserPluginsOnSite()) return out;
	// The store is chosen by the first read (`db`); asked for here so the check below is of the store in use.
	await db();
	if (dbName !== CLOUD_RENDER_STORE) return out;
	const state = await siteState();
	const rule = state?.cloudRender ?? CLOUD_RENDER_OFF;
	// First, whatever this render names: what is not approved now stops drawing.
	for (const row of await getRows()) {
		if (!row.enabled || approvedRow(rule, row)) continue;
		await putRow({ ...row, enabled: false, grants: [], lastError: "Not approved for cloud render on this site." });
		changed();
	}
	if (!rule.on) return out;
	out.on = true;
	for (const plugin of rule.plugins) {
		const prefix = pluginClipKindId(plugin.id, "");
		if (!kindIds.some((kind) => kind.startsWith(prefix))) continue;
		let row = await getRow(plugin.id);
		if (!row || !approvedRow(rule, row)) {
			const added = await installApprovedVersion(plugin);
			if (!added.ok) {
				out.skipped.push({ id: plugin.id, why: added.error });
				continue;
			}
			row = await getRow(plugin.id);
		}
		if (!row || !approvedRow(rule, row)) {
			out.skipped.push({ id: plugin.id, why: "The file kept here is not the approved one." });
			continue;
		}
		const hold = holdOf(row, state);
		if (hold) {
			out.skipped.push({ id: plugin.id, why: holdSentence(hold) });
			continue;
		}
		const grants: PluginPermission[] = cloudRenderGrants(row.manifest.permissions);
		if (!(row.enabled && row.grants.length === grants.length && grants.every((grant) => row.grants.includes(grant)))) {
			await putRow({ ...row, enabled: true, grants, lastError: null });
			changed();
		}
		out.started.push({ id: row.id, version: row.version });
	}
	return out;
}

/** Fetch one approved version from this site's directory and keep it, switched off: the file must be the approved one. */
async function installApprovedVersion(plugin: CloudRenderPlugin): Promise<DesktopPluginResult> {
	const url = `${location.origin}${pluginDownloadPath(plugin.id, plugin.version)}`;
	let bytes: Uint8Array;
	try {
		const res = await fetch(url, { credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(60_000) });
		if (!res.ok) throw new Error(String(res.status));
		bytes = new Uint8Array(await res.arrayBuffer());
	} catch {
		return { ok: false, error: pluginStatusFill("downloadFailed") };
	}
	if (bytes.length > MAX_PACKED) return { ok: false, error: "The plugin file is larger than 20 MB." };
	const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))].map((b) => b.toString(16).padStart(2, "0")).join("");
	if (digest !== plugin.sha256) return { ok: false, error: pluginStatusFill("downloadMismatch") };
	const found = await unzip(new File([bytes as Uint8Array<ArrayBuffer>], `${plugin.id}.aeplugin`));
	if (typeof found !== "string") {
		const manifest = found[PLUGIN_MANIFEST_FILE];
		const named = manifest ? parsePluginManifestText(new TextDecoder().decode(manifest)) : null;
		if (named?.ok && (named.manifest.id !== plugin.id || named.manifest.version !== plugin.version)) return { ok: false, error: pluginStatusFill("downloadMismatch") };
	}
	return install(found, "package", { url, site: location.origin, sha256: digest }, true);
}

// ---------------------------------------------------------------- the prompt

function locale(): Locale {
	const lang = (document.documentElement.lang || navigator.language || "").slice(0, 2).toLowerCase();
	return isLocale(lang) ? lang : DEFAULT_LOCALE;
}

/** The app's permission prompt, drawn in the page. Refusing is the default. */
function ask(row: Row): Promise<boolean> {
	const text = pluginPromptText(locale(), {
		name: row.manifest.name,
		author: row.manifest.author,
		version: row.manifest.version,
		folder: row.source === "folder",
		filesChanged: Boolean(row.lastError),
		...(row.origin ? { origin: { url: row.origin.url, site: row.origin.site, actionEditor: isActionEditorSite(row.origin.site) } } : {}),
		asks: row.manifest.permissions.map((permission) => ({ permission, approvedBefore: row.grants.includes(permission) })),
	});
	return askInPage(text);
}

// ---------------------------------------------------------------- the frame's page

/** Each plugin's page, made once per set of files. */
const pages = new Map<string, string>();
let sdk: Promise<string> | null = null;

function sdkText(): Promise<string> {
	sdk ??= (async () => {
		const root = (globalThis as { __AE_ROOT__?: string }).__AE_ROOT__ ?? location.origin;
		const res = await fetch(`${root}/sdk/v1.js`);
		if (!res.ok) throw new Error("The plugin script (sdk/v1.js) is missing from this page's files.");
		return res.text();
	})().catch((err) => {
		sdk = null;
		throw err;
	});
	return sdk;
}

function resolvePath(from: string, ref: string): string | null {
	if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(ref)) return null;
	const clean = ref.split(/[?#]/)[0] ?? "";
	const parts = clean.startsWith("/") ? [] : from.split("/").slice(0, -1);
	for (const part of clean.replace(/^\/+/, "").split("/")) {
		if (part === "..") parts.pop();
		else if (part && part !== ".") parts.push(part);
	}
	return parts.join("/");
}

function dataUrl(path: string, bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return `data:${TYPES[pluginPathExtension(path)] ?? "application/octet-stream"};base64,${btoa(binary)}`;
}

/** The plugin's page with its scripts, styles and the SDK inside it: a `blob:` page needs no address of its own. */
async function buildPage(row: Row, files: Files, removeWebRtc = false): Promise<string> {
	const main = row.manifest.main as string;
	const text = (path: string) => new TextDecoder().decode(files[path]);
	const sdkSource = await sdkText();
	const scriptBody = (source: string) => source.replace(/<\/(script)/gi, "<\\/$1");
	let html = text(main);
	html = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (whole, before: string, src: string, after: string) => {
		const attrs = `${before}${after}`.replace(/\s+/g, " ").trimEnd();
		if (src === "/sdk/v1.js") return `<script${attrs}>${scriptBody(sdkSource)}</script>`;
		const path = resolvePath(main, src);
		return path && files[path] ? `<script${attrs}>${scriptBody(text(path))}</script>` : whole;
	});
	html = html.replace(/<link\b[^>]*>/gi, (tag) => {
		if (!/\brel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
		const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
		const path = href ? resolvePath(main, href) : null;
		return path && files[path] ? `<style>${text(path).replace(/<\/(style)/gi, "<\\/$1")}</style>` : tag;
	});
	// Pictures, sounds and the like among its files: given by value, as a blob: page has no folder to find them in.
	html = html.replace(/\b(src|href|poster)\s*=\s*(["'])([^"']+)\2/gi, (whole, attr: string, quote: string, ref: string) => {
		const path = resolvePath(main, ref);
		return path && files[path] && !/\.(html|js|mjs|css)$/i.test(path) ? `${attr}=${quote}${dataUrl(path, files[path])}${quote}` : whole;
	});
	html = withFramePolicy(html, removeWebRtc);
	return URL.createObjectURL(new Blob([html], { type: "text/html" }));
}

/**
 * The policy goes before anything the plugin wrote: a `<meta>` first in the
 * document opens its head, so a script the plugin put ahead of its own
 * `<head>` still comes after the rule. Its own doctype is dropped (one is put
 * first) and its `<html>` and `<head>` tags then join the ones already open.
 */
export function withFramePolicy(html: string, removeWebRtc = false): string {
	const body = html.replace(/^\uFEFF?\s*<!doctype[^>]*>/i, "");
	return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">${removeWebRtc ? `<script>${WEBRTC_REMOVER}</script>` : ""}${body}`;
}

/**
 * Run first in a plugin's page when the site's owner chose to remove WebRTC
 * (`pluginBrowserWebRtc: "remove"`): the WebRTC objects are taken out of the
 * page, and out of each frame the plugin makes as it reaches for its window.
 * A higher bar, not a wall: a frame's window reached another way (`window[0]`)
 * still has them. Browsers do not enforce `webrtc 'block'` yet.
 */
const WEBRTC_REMOVER = `(function(){var names=["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceCandidate","RTCSessionDescription","RTCRtpSender","RTCRtpReceiver","RTCRtpTransceiver","RTCDtlsTransport","RTCIceTransport","RTCSctpTransport","RTCCertificate","RTCDTMFSender","RTCEncodedAudioFrame","RTCEncodedVideoFrame","RTCRtpScriptTransform"];function strip(w){for(var i=0;i<names.length;i++){try{delete w[names[i]]}catch(e){}try{Object.defineProperty(w,names[i],{value:undefined,writable:false,configurable:false})}catch(e){}}}strip(window);[["HTMLIFrameElement","contentWindow"],["HTMLFrameElement","contentWindow"],["HTMLObjectElement","contentWindow"]].forEach(function(p){var c=window[p[0]];var d=c&&Object.getOwnPropertyDescriptor(c.prototype,p[1]);if(!d||!d.get)return;Object.defineProperty(c.prototype,p[1],{configurable:false,enumerable:d.enumerable,get:function(){var w=d.get.call(this);if(w){try{strip(w)}catch(e){}}return w}})})})();`;

// ---------------------------------------------------------------- the bridge

async function change(id: string, edit: (row: Row) => Row): Promise<DesktopPluginResult> {
	const row = await getRow(id);
	if (!row) return { ok: false, error: "That plugin is not added." };
	const next = edit(row);
	await putRow(next);
	changed();
	return { ok: true, plugin: describe(next) };
}

async function values(id: string): Promise<PluginStorageValues> {
	return (await tx<PluginStorageValues | undefined>("values", "readonly", (s) => s.get(id))) ?? Object.create(null);
}

let made: DesktopPlugins | null = null;

/** On a cloud render page nothing is added or switched on by hand: only `installForCloudRender` does either. */
const CLOUD_RENDER_ONLY = "A cloud render page runs only the plugins the site's owner approved for cloud render.";
const CLOUD_RENDER_NO_STORAGE = "A plugin keeps nothing in a cloud render.";

/** The browser's plugins, or null where the page did not turn them on. */
export function browserPlugins(): DesktopPlugins | null {
	if (!browserPluginsOn()) return null;
	// No `openFolder`: a browser has no folder to show, and Settings → Plugins leaves the button out.
	made ??= {
		list: async () => {
			const rows = await getRows();
			const state = await siteState();
			await applyHolds(rows, state);
			return (await getRows()).map((row) => describe(row, holdOf(row, state), state?.removeWebRtc === true));
		},
		add: async () => {
			if (cloudRenderPluginsPage()) return { ok: false, error: CLOUD_RENDER_ONLY };
			const files = await pick(false);
			if (!files?.[0]) return { ok: false, error: "", canceled: true };
			return install(await unzip(files[0]), "package");
		},
		addFolder: async () => {
			if (cloudRenderPluginsPage()) return { ok: false, error: CLOUD_RENDER_ONLY };
			const files = await pick(true);
			if (!files?.length) return { ok: false, error: "", canceled: true };
			return install(await readFolder(files), "folder");
		},
		addDropped: async (file: File) => (cloudRenderPluginsPage() ? { ok: false, error: CLOUD_RENDER_ONLY } : install(await unzip(file), "package")),
		enable: async (id, on = true) => {
			const row = await getRow(id);
			if (!row) return { ok: false, error: "That plugin is not added." };
			if (!on) return change(id, (r) => ({ ...r, enabled: false }));
			if (cloudRenderPluginsPage()) return { ok: false, error: CLOUD_RENDER_ONLY };
			const hold = holdOf(row, await siteState());
			if (hold) return { ok: false, error: holdSentence(hold) };
			if (!(await ask(row))) return { ok: false, error: "", canceled: true };
			return change(id, (r) => ({ ...r, enabled: true, grants: [...r.manifest.permissions], lastError: null }));
		},
		revoke: async (id, permission) => change(id, (r) => ({ ...r, grants: r.grants.filter((g) => g !== permission) })),
		remove: async (id) => {
			for (const store of ["rows", "files", "values"]) await tx<void>(store, "readwrite", (s) => s.delete(id));
			const page = pages.get(id);
			if (page) URL.revokeObjectURL(page);
			pages.delete(id);
			changed();
			return { ok: true };
		},
		reload: async (id) => {
			const page = pages.get(id);
			if (page) URL.revokeObjectURL(page);
			pages.delete(id);
			return change(id, (r) => r);
		},
		// Removing the frame ends what ran in it; nothing else shares it.
		endProcess: async (): Promise<DesktopPluginEnded> => ({ ended: true, plugins: [] }),
		frameUrl: async (id): Promise<DesktopPluginFrameUrl> => {
			const row = await getRow(id);
			if (!row?.enabled || !row.manifest.main) return { ok: false, error: "The plugin is switched off." };
			const hold = holdOf(row, await siteState());
			if (hold) return { ok: false, error: holdSentence(hold) };
			// Asked again as its page starts: the owner may have removed the approval since it was added.
			if (cloudRenderPluginsPage() && !approvedRow((await siteState())?.cloudRender ?? CLOUD_RENDER_OFF, row)) return { ok: false, error: "Not approved for cloud render on this site." };
			try {
				let page = pages.get(id);
				if (!page) {
					const files = await tx<Files | undefined>("files", "readonly", (s) => s.get(id));
					if (!files) return { ok: false, error: "The plugin's files are not in this browser any more." };
					page = await buildPage(row, files, (await siteState())?.removeWebRtc === true);
					pages.set(id, page);
				}
				return { ok: true, base: page, main: "" };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
		...(browserPluginsOnSite() && !cloudRenderPluginsPage() ? { directory: siteDirectory, installFromDirectory: installFromSiteDirectory } : {}),
		// A cloud render machine's browser is shared by every account it renders for, so a plugin keeps
		// nothing there: a read finds nothing and a write is refused.
		storageGet: async (id, key): Promise<DesktopPluginStorageGet> => pluginStorageGet(cloudRenderPluginsPage() ? Object.create(null) : await values(id), key),
		storageSet: async (id, key, value): Promise<DesktopPluginDone> => {
			if (cloudRenderPluginsPage()) return { ok: false, error: CLOUD_RENDER_NO_STORAGE };
			const next = pluginStorageSet(await values(id), key, value);
			if (!next.ok) return next;
			await tx<void>("values", "readwrite", (s) => s.put(next.values, id));
			return { ok: true };
		},
		storageDelete: async (id, key): Promise<DesktopPluginDone> => {
			if (cloudRenderPluginsPage()) return { ok: false, error: CLOUD_RENDER_NO_STORAGE };
			const next = pluginStorageDelete(await values(id), key);
			if (!next.ok) return next;
			if (next.changed) await tx<void>("values", "readwrite", (s) => s.put(next.values, id));
			return { ok: true };
		},
		icon: async (id) => {
			const row = await getRow(id);
			const path = row?.manifest.icon;
			if (!path) return null;
			const files = await tx<Files | undefined>("files", "readonly", (s) => s.get(id));
			const bytes = files?.[path];
			return bytes && bytes.length <= 256 * 1024 && /^image\//.test(TYPES[pluginPathExtension(path)] ?? "") ? dataUrl(path, bytes) : null;
		},
		onChanged: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as Omit<DesktopPlugins, "openFolder"> as DesktopPlugins;
	return made;
}
