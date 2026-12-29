/**
 * Addresses of the site owner's own pages (/press, /about, /company/team):
 * the rules only, shared by /admin → Pages and the server (lib/pages/site.ts).
 *
 * The page at an address is found by src/routes/$.tsx, the router's last
 * resort, so a page can never cover one of the app's own addresses; the list
 * here refuses those up front, instead of saving a page nobody could open.
 */

export const SITE_PATH_MAX = 100;
export const SITE_PATH_PARTS = 3;

/** Addresses the app answers itself until the owner publishes a page there (src/routes/privacy.tsx). */
export const REPLACEABLE_PATHS: readonly string[] = ["privacy"];

/**
 * The address the layout of every client's plan is saved at: the pages are at /plan/<token>
 * (lib/pages/site.ts clientPlanLayout). The address itself, and every other address under it, are
 * promotion plans (src/routes/plan).
 */
export const CLIENT_PLAN_PATH = "plan";

/** Whether what follows /plan/ is a client's plan and not the name of a promotion plan. */
export const isClientPlanToken = (id: string): boolean => /^[0-9a-f]{32}$/.test(id);

/** Shows the site's owner the layout with a made-up plan in it, and everyone else nothing. */
export const CLIENT_PLAN_SAMPLE_TOKEN = "0".repeat(32);

/** Where a saved page is opened from /admin → Pages: its address, or the sample for the layout of clients' plans. */
export const openSitePath = (path: string): string => (path === CLIENT_PLAN_PATH ? `/${path}/${CLIENT_PLAN_SAMPLE_TOKEN}` : `/${path}`);

/**
 * First parts of the app's own addresses and of the files under public/.
 * test/site-pages.test.ts fails when a route or folder is added and not
 * listed here.
 */
export const RESERVED_PATHS: readonly string[] = [
	// Routes (src/routes)
	"admin", "ai-window", "api", "avatar-invite", "buy", "claim", "cloned-voice-invite", "coming-soon", "connect",
	"content-rewards-ai", "developers", "document", "ext", "guest", "help", "host", "inspiration-invite", "licenses", "live",
	"login", "mcp", "oauth", "object-invite", "plan", "plugins", "recorder", "set", "set-invite", "setup", "signup",
	"social", "start", "storyline-invite", "team", "u", "ugc", "unlock", "upgrade", "upload", "worker", "workspace",
	// Addresses another rule answers (proxy.ts, src/site-rules.ts, lib/site/account-pages.ts) and the server's own
	"app", "assets", "experiences", "extension", "node_modules", "src",
	// Folders under public/
	"action-editor-demo", "avatars", "cfs-web", "desktop", "fleet-fixtures", "fonts", "generated", "graphics-previews", "landing", "lib",
	"models", "pdfjs-dist", "samples", "sdk", "sfx", "shared", "talking-objects", "whiteboard-hands", "wllama",
];

const PART = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** What was typed as an address, as a path without its first slash: " /Press Kit/ " → "press-kit". */
export function normalizeSitePath(input: string): string {
	return input
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.split("/")
		.map((part) => part.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))
		.filter(Boolean)
		.join("/");
}

/** Why a page can't have this (normalized) path, in words for the owner; null when it can. Whether another page has it is the database's answer. */
export function sitePathProblem(path: string): string | null {
	if (!path) return "Give the page an address, such as /press.";
	const parts = path.split("/");
	if (!parts.every((p) => PART.test(p))) return "An address holds letters, numbers and hyphens, such as /press or /company/team.";
	if (path.length > SITE_PATH_MAX) return `An address is at most ${SITE_PATH_MAX} characters.`;
	if (parts.length > SITE_PATH_PARTS) return `An address has at most ${SITE_PATH_PARTS} parts.`;
	if (path !== CLIENT_PLAN_PATH && RESERVED_PATHS.includes(parts[0])) return `/${parts[0]} is one of the app's own addresses. Choose another.`;
	return null;
}
