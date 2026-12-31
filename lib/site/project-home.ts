/**
 * The Action Editor project's own site: where its plugin directory and blocklist, developer and
 * plugin docs, training and the shared feed are published, and where programs that run outside
 * any site (the desktop app, the agent bridge, a shared artifact copy) send a person by default.
 * To this code it is what wordpress.org is to WordPress.
 *
 * This is the one place the address is written. A project run under another name sets
 * `PUBLIC_PROJECT_HOME` (https://…) when it builds; a site's OWN address is never this one: it
 * comes from /admin → Site → Address (lib/site/app-origin.ts, lib/site/public-site.ts).
 *
 * Pure, no imports: the desktop app and the bridge bundle it.
 */

/** The address as it is written out, here and in the guide for AI apps (docs/mcp). */
export const WRITTEN_PROJECT_HOME = "https://www.actioneditor.com";

function homeFrom(raw: string | undefined): string {
	const value = raw?.trim();
	if (!value) return WRITTEN_PROJECT_HOME;
	try {
		const url = new URL(value);
		return url.protocol === "https:" ? url.origin : WRITTEN_PROJECT_HOME;
	} catch {
		return WRITTEN_PROJECT_HOME;
	}
}

/** `https://host`, no trailing slash. */
export const PROJECT_HOME: string = homeFrom(typeof process !== "undefined" ? process.env.PUBLIC_PROJECT_HOME : undefined);

/**
 * The project's source code: where "Open source · Star on GitHub" leads from the landing page,
 * the editor's account panel, the developer docs and the desktop app's Help menu. Like the
 * address above it names the Action Editor project itself, whatever site the code runs on.
 */
export const PROJECT_REPOSITORY = "https://github.com/action-editor/actioneditor";

/** The host alone: `www.actioneditor.com`. */
export const PROJECT_HOME_HOST: string = new URL(PROJECT_HOME).host;

/** The host with and without `www.`: both name the project's site. */
export const PROJECT_HOME_HOSTS: readonly string[] = PROJECT_HOME_HOST.startsWith("www.")
	? [PROJECT_HOME_HOST.slice(4), PROJECT_HOME_HOST]
	: [PROJECT_HOME_HOST, `www.${PROJECT_HOME_HOST}`];

/** Whether an origin (https only) is the project's own site. */
export function isProjectHome(origin: string | null | undefined): boolean {
	if (!origin) return false;
	try {
		const url = new URL(origin);
		return url.protocol === "https:" && PROJECT_HOME_HOSTS.includes(url.hostname);
	} catch {
		return false;
	}
}
