/**
 * Account Data: what this browser keeps for a person, in the groups the
 * Export → Account Data… and Import windows offer
 * (editor/AccountDataDialog.tsx). Each group names the IndexedDB databases
 * that hold it; the export reads every store of each one, the import writes
 * the rows back (services/account-data/browser-store.ts).
 *
 * Adding a browser database? Add it to a group here, or to NOT_EXPORTED with
 * the reason. `test/account-data.test.ts` fails when a file that opens
 * IndexedDB (or uses idb-keyval) is the owner of no entry in either list.
 *
 * Nothing here touches the browser at import time: the unit test loads it in
 * Node.
 */

export type AccountDataCategoryId =
	| "templates"
	| "media"
	| "files"
	| "pipelines"
	| "storylines"
	| "avatars"
	| "sets"
	| "voices"
	| "livestreams"
	| "posts"
	| "scheduled"
	| "chats"
	| "research"
	| "affiliateLinks"
	| "graphics"
	| "documents"
	| "productLab"
	| "plugins"
	| "aiKeys"
	| "preferences";

export interface BrowserDatabaseSpec {
	/** The IndexedDB database name. Never rename one: guests' work is in it. */
	name: string;
	/** The file that opens it, from the repository root. */
	owner: string;
	/** Only these stores; every store when left out. */
	stores?: string[];
	/** Only rows whose (string) key starts with one of these: a shared idb-keyval store. */
	keyPrefixes?: string[];
}

export interface AccountDataCategory {
	id: AccountDataCategoryId;
	databases: BrowserDatabaseSpec[];
	/** The editor's settings in localStorage (exportableLocalStorageKey). */
	localStorage?: boolean;
}

/** idb-keyval's default database, shared by the document editor and Product Lab. */
const KEYVAL_DB = "keyval-store";

export const ACCOUNT_DATA_CATEGORIES: readonly AccountDataCategory[] = [
	{
		id: "templates",
		databases: [
			{ name: "openreel-local-projects", owner: "packages/actioneditor-editor/services/local-projects.ts" },
			{ name: "openreel-projects", owner: "packages/actioneditor-editor/services/project-manager.ts" },
			{ name: "openreel-templates", owner: "packages/actioneditor-core/src/template/template-engine.ts" },
		],
	},
	{
		id: "media",
		databases: [{ name: "openreel-db", owner: "packages/actioneditor-core/src/storage/storage-engine.ts" }],
	},
	{
		id: "files",
		databases: [{ name: "openreel-local-sources", owner: "packages/actioneditor-editor/services/local-sources.ts" }],
	},
	{
		id: "pipelines",
		databases: [
			{ name: "openreel-local-pipelines", owner: "packages/actioneditor-editor/services/local-pipelines.ts" },
			{ name: "openreel-local-web-sources", owner: "packages/actioneditor-editor/services/local-web-sources.ts" },
		],
	},
	{
		id: "storylines",
		databases: [{ name: "ec-local-storylines", owner: "packages/actioneditor-editor/services/local-storylines.ts" }],
	},
	{
		id: "avatars",
		databases: [{ name: "ec-local-avatars", owner: "packages/actioneditor-editor/services/local-avatars.ts" }],
	},
	{
		// Their photos and models are blobs in the media store, so they travel with "media".
		id: "sets",
		databases: [{ name: "ec-local-library", owner: "packages/actioneditor-editor/services/local-library.ts" }],
	},
	{
		id: "voices",
		databases: [{ name: "openreel-local-voices", owner: "packages/actioneditor-editor/services/local-voices.ts" }],
	},
	{
		id: "livestreams",
		databases: [{ name: "openreel-local-livestreams", owner: "packages/actioneditor-editor/services/local-livestreams.ts" }],
	},
	{
		id: "posts",
		databases: [{ name: "ec-local-posts", owner: "packages/actioneditor-editor/services/local-posts.ts" }],
	},
	{
		id: "scheduled",
		databases: [{ name: "ae-local-scheduled", owner: "packages/actioneditor-editor/services/local-scheduled-work.ts" }],
	},
	{
		id: "chats",
		databases: [
			{ name: "openreel-local-director-chats", owner: "packages/actioneditor-editor/services/local-director-chats.ts" },
		],
	},
	{
		id: "research",
		databases: [{ name: "openreel-local-research", owner: "packages/actioneditor-editor/services/local-research.ts" }],
	},
	{
		id: "affiliateLinks",
		databases: [
			{ name: "openreel-local-affiliate-links", owner: "packages/actioneditor-editor/services/local-affiliate-links.ts" },
		],
	},
	{
		id: "graphics",
		databases: [
			{ name: "openreel-motion-presets", owner: "packages/actioneditor-editor/services/motion-presets.ts" },
			{ name: "ec-guest", owner: "packages/actioneditor-editor/editor/motion/guest-kinds.ts" },
			{ name: "ec.guest.graphics", owner: "packages/actioneditor-editor/editor/motion/save-user-kind.ts" },
		],
	},
	{
		id: "documents",
		databases: [
			{ name: KEYVAL_DB, owner: "app/(workspace)/document/lib/local/document-idb.ts", keyPrefixes: ["document-editor:"] },
		],
	},
	{
		id: "productLab",
		databases: [
			{
				name: KEYVAL_DB,
				owner: "packages/actioneditor-editor/editor/product-lab/local-offers.ts",
				keyPrefixes: ["product-lab:"],
			},
		],
	},
	{
		id: "plugins",
		databases: [{ name: "ae-player-plugins", owner: "lib/desktop/browser-plugins.ts" }],
	},
	{
		// Still locked with the person's password: the file holds no key in the clear.
		id: "aiKeys",
		databases: [{ name: "openreel-secure", owner: "packages/actioneditor-editor/services/secure-storage.ts" }],
	},
	{ id: "preferences", databases: [], localStorage: true },
];

/** Browser databases left out of Account Data on purpose, and why. */
export const NOT_EXPORTED: readonly { name: string; owner: string; why: string }[] = [
	{
		name: "openreel-autosave",
		owner: "packages/actioneditor-editor/services/auto-save.ts",
		why: "recovery snapshots of this browser's own editor sessions; another browser would offer them as lost work",
	},
	{
		name: "openreel-unsaved",
		owner: "packages/actioneditor-editor/services/unsaved-copy.ts",
		why: "changes this browser's editor has not saved yet, offered where they were made and deleted once they are saved",
	},
	{
		name: "action-editor-node-link",
		owner: "lib/node-link/browser-spaces.ts",
		why: "this browser's own signing key, made non-extractable so it never leaves the browser",
	},
	{
		name: "ae-cloud-render-plugins",
		owner: "lib/desktop/browser-plugins.ts",
		why: "a cloud render machine's page only",
	},
];

/**
 * localStorage keys that never go in the file: sign-in, device identity and
 * keys kept in the clear. Everything else the editor keeps there (panel
 * layout, model picks, finished tours, guest graphics) is "preferences".
 */
const LOCAL_STORAGE_NEVER: readonly RegExp[] = [
	/^sb-/,
	/token|secret|password|passphrase|auth|session|cookie|credential/i,
	/^ec_mcp_raw_keys$/,
	/^ec\.guest\.id$/,
	/^actionEditor\.localAi\.computer$/,
	/^ae\.node-link\./,
	// Each open tab's last memory report for the browser AI budget
	// (REALM_REPORT_KEY in lib/browser-ai/realm-sync.ts): about one tab, gone in a minute.
	/^ec-ai:v\d+:report:/,
	// Analytics and third-party widgets.
	/^_/,
	/^ph_/,
	/^intercom/i,
];

export function exportableLocalStorageKey(key: string): boolean {
	return !LOCAL_STORAGE_NEVER.some((re) => re.test(key));
}

/**
 * The local template list: an index of the `openreel-local-projects` rows
 * (GUEST_PROJECTS_KEY in lib/editor/session.ts, kept by
 * services/local-projects.ts). The menu also lists index entries with no row.
 */
export const LOCAL_TEMPLATE_INDEX_KEY = "ec.guest.projects";
/** The template the next visit opens (LAST_OWN_SAVE_KEY in services/local-projects.ts). */
export const LAST_OWN_TEMPLATE_KEY = "openreel-local-last-own-template";

interface TemplateIndexEntry {
	id: string;
	updatedAt?: number;
}

function parseTemplateIndex(raw: string | null): TemplateIndexEntry[] {
	if (!raw) return [];
	try {
		const list = JSON.parse(raw) as unknown;
		if (!Array.isArray(list)) return [];
		return list.filter((r): r is TemplateIndexEntry => !!r && typeof r === "object" && typeof (r as TemplateIndexEntry).id === "string");
	} catch {
		return [];
	}
}

/** Both lists, one entry per id: the newer one wins, newest first. */
function mergeTemplateIndex(current: string | null, incoming: string): string {
	const merged = new Map<string, TemplateIndexEntry>();
	for (const entry of [...parseTemplateIndex(current), ...parseTemplateIndex(incoming)]) {
		const had = merged.get(entry.id);
		if (!had || (entry.updatedAt ?? 0) >= (had.updatedAt ?? 0)) merged.set(entry.id, entry);
	}
	return JSON.stringify([...merged.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)));
}

/**
 * Settings an import combines with this browser's value instead of
 * overwriting it: the template list would otherwise lose every template
 * the file does not have, and the next visit would open the file's template.
 */
const LOCAL_STORAGE_ON_IMPORT: Readonly<Record<string, (current: string | null, incoming: string) => string>> = {
	[LOCAL_TEMPLATE_INDEX_KEY]: mergeTemplateIndex,
	[LAST_OWN_TEMPLATE_KEY]: (current, incoming) => current ?? incoming,
};

/** The value an import writes for a localStorage key, given this browser's current value. */
export function importedLocalStorageValue(key: string, current: string | null, incoming: string): string {
	const rule = LOCAL_STORAGE_ON_IMPORT[key];
	return rule ? rule(current, incoming) : incoming;
}

export function accountDataCategory(id: string): AccountDataCategory | undefined {
	return ACCOUNT_DATA_CATEGORIES.find((c) => c.id === id);
}

/** Does `key` belong to `spec` (its key prefixes, when it has any)? */
export function keyInSpec(spec: BrowserDatabaseSpec, key: unknown): boolean {
	if (!spec.keyPrefixes) return true;
	return typeof key === "string" && spec.keyPrefixes.some((p) => key.startsWith(p));
}
