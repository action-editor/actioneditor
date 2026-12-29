/**
 * Plugins next to a signed-in account. Four permissions reach the account, each its own line
 * in the prompt:
 *
 * - `account.files.read`: list and open files in the account's storage;
 * - `account.files.write`: save a file there (counted against storage);
 * - `account.credits`: run paid cloud jobs on the account's credits;
 * - `account.post`: queue or publish to the account's connected social accounts.
 *
 * A plugin runs account tools by name (`account.call`), and only the tools in
 * `PLUGIN_ACCOUNT_TOOLS`, each under the permission listed there. Whether the
 * person confirms each call is the site owner's choice (D40,
 * `pluginAccountConfirm`), stated in the site manifest as `plugins.accountConfirm`.
 *
 * Pure, no imports. Tested in test/plugin-account.test.ts.
 */

export const PLUGIN_ACCOUNT_PERMISSIONS = ["account.files.read", "account.files.write", "account.credits", "account.post"] as const;
export type PluginAccountPermission = (typeof PLUGIN_ACCOUNT_PERMISSIONS)[number];

export function isPluginAccountPermission(value: unknown): value is PluginAccountPermission {
	return PLUGIN_ACCOUNT_PERMISSIONS.includes(value as PluginAccountPermission);
}

/**
 * The account tools a plugin may run, and the permission each needs. A tool
 * not listed is refused, whatever the plugin holds. Reading files is listed
 * here and also has its own calls (`account.files.list`, `account.files.open`).
 * `mcp_job_status` follows a job a credits tool started.
 */
export const PLUGIN_ACCOUNT_TOOLS: Readonly<Record<string, PluginAccountPermission>> = {
	folder_browse: "account.files.read",
	media_search: "account.files.read",
	folder_create: "account.files.write",
	editor_generate_image: "account.credits",
	editor_ai_image: "account.credits",
	editor_animate_image: "account.credits",
	editor_ai_scene: "account.credits",
	editor_animate_scene: "account.credits",
	editor_generate_portrait: "account.credits",
	editor_upscale_video: "account.credits",
	narrate: "account.credits",
	translate: "account.credits",
	talking_scene: "account.credits",
	source_transcribe: "account.credits",
	template_render_video: "account.credits",
	mcp_job_status: "account.credits",
	social_accounts_list: "account.post",
	queue_add_post: "account.post",
	queue_add_video: "account.post",
	queue_schedule: "account.post",
	queue_post_now: "account.post",
	publish: "account.post",
};

export function pluginAccountToolPermission(tool: string): PluginAccountPermission | null {
	return Object.hasOwn(PLUGIN_ACCOUNT_TOOLS, tool) ? PLUGIN_ACCOUNT_TOOLS[tool] : null;
}

/** The posting tools that let a clip out of review (lib/mcp/approval.ts). */
const LETS_OUT: ReadonlySet<string> = new Set(["queue_schedule", "publish"]);

/** The arguments a plugin's call goes with. The person let this plugin post, call by call or once for all (D40): that is their yes. */
export function pluginAccountArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
	return LETS_OUT.has(tool) ? { ...args, userApproved: true } : args;
}

/**
 * When a call is confirmed (D40, the site owner's choice):
 * - `once`: the prompt when the plugin is switched on is enough;
 * - `spend-post`: also each call that spends credits or posts;
 * - `every`: each account call.
 */
export type PluginAccountConfirm = "once" | "spend-post" | "every";
export const PLUGIN_ACCOUNT_CONFIRMS: readonly PluginAccountConfirm[] = ["once", "spend-post", "every"];
/** New sites, and a site whose manifest cannot be read: spending and posting cannot be undone. */
export const PLUGIN_ACCOUNT_CONFIRM_DEFAULT: PluginAccountConfirm = "spend-post";

export function asPluginAccountConfirm(value: unknown): PluginAccountConfirm | null {
	return PLUGIN_ACCOUNT_CONFIRMS.includes(value as PluginAccountConfirm) ? (value as PluginAccountConfirm) : null;
}

export function pluginAccountNeedsConfirm(mode: PluginAccountConfirm, permission: PluginAccountPermission): boolean {
	if (mode === "every") return true;
	if (mode === "once") return false;
	return permission === "account.credits" || permission === "account.post";
}

/** The site manifest's `plugins.accountConfirm`, or null when it states none. */
export function pluginAccountConfirmFromManifest(text: string): PluginAccountConfirm | null {
	try {
		const data = JSON.parse(text) as { plugins?: { accountConfirm?: unknown } } | null;
		return asPluginAccountConfirm(data?.plugins?.accountConfirm);
	} catch {
		return null;
	}
}

/**
 * The oldest desktop app whose main process may give plugins to this site's
 * online window (D41). The site's broker and the app's checks ship apart:
 * raise this when the broker starts to count on something the app does.
 * Stated in the manifest as `plugins.desktopMinVersion`; an app older than
 * it, or a site that states none, keeps plugins to the bundled copy.
 */
export const PLUGIN_MIN_DESKTOP_VERSION = "0.1.0";

/** `plugins.desktopMinVersion` in a site manifest's text, or null. */
export function pluginDesktopMinVersionFromManifest(text: string): string | null {
	try {
		const data = JSON.parse(text) as { plugins?: { desktopMinVersion?: unknown } } | null;
		const value = data?.plugins?.desktopMinVersion;
		return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value) ? value : null;
	} catch {
		return null;
	}
}

/** Whether version `have` (x.y.z, any suffix ignored) is at least `need`. */
export function versionAtLeast(have: string, need: string): boolean {
	const parts = (v: string) => (v.match(/^(\d+)\.(\d+)\.(\d+)/)?.slice(1) ?? []).map(Number);
	const a = parts(have);
	const b = parts(need);
	if (a.length !== 3 || b.length !== 3) return false;
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] > b[i];
	}
	return true;
}

/**
 * Every https address in a tool's answer: the files `account.files.open` may
 * then fetch for this plugin. A plugin cannot name a file it was not shown.
 */
export function addressesIn(value: unknown, into: Set<string>, depth = 0): Set<string> {
	if (depth > 12 || into.size > 5000) return into;
	if (typeof value === "string") {
		if (/^https:\/\/\S+$/.test(value) && value.length <= 4096) into.add(value);
	} else if (Array.isArray(value)) {
		for (const item of value) addressesIn(item, into, depth + 1);
	} else if (value && typeof value === "object") {
		for (const item of Object.values(value as Record<string, unknown>)) addressesIn(item, into, depth + 1);
	}
	return into;
}
