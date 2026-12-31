/**
 * The block list: a small file of the Action Editor project,
 * `lib/desktop/plugin-blocklist.json`, that names plugins and tool servers no
 * editor may run. Every site gives it out at {@link PLUGIN_BLOCKLIST_PATH}
 * (lib/site/project-blocklist.ts keeps it as the project's site has it). Until
 * installers are signed and the app can update itself it is the only way to
 * stop a bad plugin on other people's computers.
 *
 *   {
 *     "version": 1,
 *     "updated": "2026-12-02",
 *     "blocked": [
 *       { "id": "com.example.bad-plugin", "reason": "It sends project files to its author." },
 *       { "hash": "<64 hex: the SHA-256 the app shows for a plugin's files>", "reason": "…" },
 *       { "address": "mcp.bad.example", "reason": "…" },
 *       { "address": "https://tools.example.com/evil/mcp", "reason": "…" }
 *     ]
 *   }
 *
 * An entry names one or more of:
 *
 * - `id`: a plugin's id, or a tool server's (`toolserver.u….<site>`);
 * - `hash`: the SHA-256 over a plugin's files, the same one an approval is
 *   tied to, so one bad release can be stopped and a fixed one let through;
 * - `address`: a tool server's address. A host alone (`mcp.bad.example`,
 *   with `:port` if the port matters) blocks every tool server on that host;
 *   a whole address blocks that one address.
 *
 * An entry that names several blocks whatever matches any of them. `reason`
 * is one sentence for the person, in English, shown in the Plugins tab.
 *
 * What the app does with it is in desktop/src/plugins.ts: it reads the file
 * at start and every few hours when online, keeps the last good copy in
 * `<userData>/plugin-blocklist.json` so a block holds offline, switches a
 * listed entry off and refuses to switch it on. A file that cannot be
 * fetched or read changes nothing: the copy from last time stays in force.
 *
 * Each site's directory has its own list too, in the same form, at
 * `/api/site/plugins/blocklist`. A site's list reaches only the plugins
 * installed from that site's directory; ours reaches every plugin (D32).
 *
 * Pure, no imports. Tested in test/plugin-blocklist.test.ts and test/plugin-review.test.ts.
 */

export const PLUGIN_BLOCKLIST_VERSION = 1;
/** Where the file is on the site. */
export const PLUGIN_BLOCKLIST_PATH = "/desktop/plugin-blocklist.json";
/** How often the app reads it again while it runs. */
export const PLUGIN_BLOCKLIST_EVERY_MS = 6 * 60 * 60 * 1000;
/** A file larger than this is not the block list. */
export const PLUGIN_BLOCKLIST_MAX_BYTES = 256 * 1024;
export const PLUGIN_BLOCKLIST_MAX_ENTRIES = 2000;
export const PLUGIN_BLOCK_REASON_MAX = 300;
/** Where a site's own list is, for the plugins its directory handed out. */
export const PLUGIN_SITE_BLOCKLIST_PATH = "/api/site/plugins/blocklist";
/** The sites whose lists the app keeps, at most: one per site it installed a plugin from. */
export const PLUGIN_SITE_BLOCKLISTS_MAX = 20;

export interface PluginBlockEntry {
	id?: string;
	hash?: string;
	address?: string;
	/** One sentence for the person; empty when the list gives none. */
	reason: string;
}

export interface PluginBlocklist {
	version: typeof PLUGIN_BLOCKLIST_VERSION;
	/** The list's own date, as written. Shown nowhere; kept for the log. */
	updated: string;
	blocked: PluginBlockEntry[];
}

export const EMPTY_PLUGIN_BLOCKLIST: PluginBlocklist = { version: PLUGIN_BLOCKLIST_VERSION, updated: "", blocked: [] };

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[a-z0-9][a-z0-9.-]{0,199}$/;

function text(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * An address as the list and the app compare it. A whole address becomes
 * `scheme://host[:port]/path` with the host in lower case and no query, no
 * fragment and no slash at the end. A host alone becomes `host[:port]` in
 * lower case. Null for anything that is neither.
 */
export function normalizeBlockAddress(value: unknown): { kind: "url" | "host"; value: string } | null {
	const raw = text(value, 2048);
	if (!raw || /\s/.test(raw)) return null;
	if (raw.includes("://")) {
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			return null;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		if (!url.hostname) return null;
		const path = url.pathname.replace(/\/+$/, "");
		return { kind: "url", value: `${url.protocol}//${url.host.toLowerCase()}${path}` };
	}
	const host = raw.toLowerCase().replace(/\.$/, "");
	if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(host)) return null;
	return { kind: "host", value: host };
}

function asEntry(value: unknown): PluginBlockEntry | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const v = value as Record<string, unknown>;
	const entry: PluginBlockEntry = { reason: text(v.reason, PLUGIN_BLOCK_REASON_MAX) };
	const id = text(v.id, 200).toLowerCase();
	if (ID.test(id)) entry.id = id;
	const hash = text(v.hash, 64).toLowerCase();
	if (HASH.test(hash)) entry.hash = hash;
	const address = normalizeBlockAddress(v.address);
	if (address) entry.address = address.value;
	// An entry that names nothing blocks nothing, and one that named something unreadable must not block everything.
	return entry.id || entry.hash || entry.address ? entry : null;
}

/**
 * Read the file. A text that is not the block list (not JSON, another
 * version, no `blocked` list, too large) is refused whole, and the caller
 * keeps the list it had. Inside a good file, an entry that makes no sense is
 * left out and the others stand. Never throws.
 */
export function parsePluginBlocklist(input: string): { ok: true; list: PluginBlocklist } | { ok: false; error: string } {
	if (typeof input !== "string") return { ok: false, error: "not text" };
	if (input.length > PLUGIN_BLOCKLIST_MAX_BYTES) return { ok: false, error: "too large" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(input);
	} catch {
		return { ok: false, error: "not JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "not a block list" };
	const file = parsed as { version?: unknown; updated?: unknown; blocked?: unknown };
	if (file.version !== PLUGIN_BLOCKLIST_VERSION) return { ok: false, error: "another version of the block list" };
	if (!Array.isArray(file.blocked)) return { ok: false, error: "no list of blocked entries" };
	if (file.blocked.length > PLUGIN_BLOCKLIST_MAX_ENTRIES) return { ok: false, error: "too many entries" };
	const blocked: PluginBlockEntry[] = [];
	for (const item of file.blocked) {
		const entry = asEntry(item);
		if (entry) blocked.push(entry);
	}
	return { ok: true, list: { version: PLUGIN_BLOCKLIST_VERSION, updated: text(file.updated, 40), blocked } };
}

export function serializePluginBlocklist(list: PluginBlocklist): string {
	return `${JSON.stringify(list, null, "\t")}\n`;
}

/** What the app knows about one row of its list when it asks whether it is blocked. */
export interface PluginBlockSubject {
	id: string;
	/** The SHA-256 of its files as they are now, and the one last approved, when they differ. */
	hashes?: readonly (string | null | undefined)[];
	/** A tool server's addresses, as its manifest writes them. */
	addresses?: readonly string[];
}

function addressMatches(entry: string, address: string): boolean {
	const subject = normalizeBlockAddress(address);
	if (!subject || subject.kind !== "url") return false;
	if (entry.includes("://")) return entry === subject.value;
	// A host alone: every address on it. `host:port` in the list means that port only.
	let url: URL;
	try {
		url = new URL(subject.value);
	} catch {
		return false;
	}
	return entry.includes(":") ? url.host === entry || `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}` === entry : url.hostname === entry;
}

/** The first entry of the list that names this plugin or tool server, or null when none does. */
export function pluginBlockEntry(list: PluginBlocklist | null | undefined, subject: PluginBlockSubject): PluginBlockEntry | null {
	if (!list) return null;
	const id = subject.id.toLowerCase();
	const hashes = (subject.hashes ?? []).filter((hash): hash is string => typeof hash === "string" && HASH.test(hash));
	const addresses = subject.addresses ?? [];
	for (const entry of list.blocked) {
		if (entry.id !== undefined && entry.id === id) return entry;
		if (entry.hash !== undefined && hashes.includes(entry.hash)) return entry;
		if (entry.address !== undefined && addresses.some((address) => addressMatches(entry.address as string, address))) return entry;
	}
	return null;
}

/**
 * The sentence a blocked row carries as its last error. The Plugins tab
 * words the block itself in the person's language (`blocked.*` in
 * plugins.json) and shows the list's reason under it; this English sentence
 * is what the log and an older page get.
 */
export function pluginBlockSentence(entry: PluginBlockEntry, toolServer: boolean): string {
	const what = toolServer ? "Action Editor has blocked this tool server." : "Action Editor has blocked this plugin.";
	return entry.reason ? `${what} ${entry.reason}` : what;
}

/** The sentence when a site's own list blocked it. `site` is the site's host. */
export function pluginSiteBlockSentence(entry: PluginBlockEntry, site: string): string {
	const what = `${site} has blocked this plugin.`;
	return entry.reason ? `${what} ${entry.reason}` : what;
}

/** Whether a row's last error is one a block list (ours or a site's) left there. */
export function isPluginBlockSentence(sentence: string | null | undefined): boolean {
	return typeof sentence === "string" && (sentence.startsWith("Action Editor has blocked this ") || /^[a-z0-9.:-]+ has blocked this plugin\./.test(sentence));
}

/** A site's own list's address, from the site the plugin's directory is on. Null unless it is an https origin. */
export function pluginSiteBlocklistUrl(site: string): string | null {
	try {
		const url = new URL(site);
		if (url.protocol !== "https:" || url.username || url.password || url.origin !== site.replace(/\/+$/, "")) return null;
		return `${url.origin}${PLUGIN_SITE_BLOCKLIST_PATH}`;
	} catch {
		return null;
	}
}

/** Which list blocks a row: ours first, then the list of the site its directory is on. `site` is null for ours. */
export function pluginBlockFor(
	ours: PluginBlocklist | null | undefined,
	sites: ReadonlyMap<string, PluginBlocklist>,
	subject: PluginBlockSubject & { site?: string | null },
): { entry: PluginBlockEntry; site: string | null } | null {
	const entry = pluginBlockEntry(ours, subject);
	if (entry) return { entry, site: null };
	const own = subject.site ? pluginBlockEntry(sites.get(subject.site), subject) : null;
	return own && subject.site ? { entry: own, site: subject.site } : null;
}

/** The sites' lists as the app keeps them in `<userData>/plugin-site-blocklists.json`: site origin → list. */
export function serializeSiteBlocklists(lists: ReadonlyMap<string, PluginBlocklist>): string {
	return `${JSON.stringify(Object.fromEntries(lists), null, "\t")}\n`;
}

/** Read the kept lists back. A damaged file, or a damaged list in it, is left out. Never throws. */
export function parseSiteBlocklists(text: string): Map<string, PluginBlocklist> {
	const out = new Map<string, PluginBlocklist>();
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return out;
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return out;
	for (const [site, list] of Object.entries(data as Record<string, unknown>)) {
		if (out.size >= PLUGIN_SITE_BLOCKLISTS_MAX || !pluginSiteBlocklistUrl(site)) continue;
		const parsed = parsePluginBlocklist(JSON.stringify(list));
		if (parsed.ok) out.set(site, parsed.list);
	}
	return out;
}

/** The address the app fetches. `override` is the test switch's address: used only when it is on this computer. */
export function pluginBlocklistUrl(siteOrigin: string, override?: string | null): string {
	if (override) {
		try {
			const url = new URL(override);
			if (url.protocol === "http:" && url.hostname === "127.0.0.1") return url.href;
		} catch {
			/* not an address: the site's own is used */
		}
	}
	return `${siteOrigin.replace(/\/+$/, "")}${PLUGIN_BLOCKLIST_PATH}`;
}
