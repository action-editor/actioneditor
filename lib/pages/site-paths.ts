/**
 * Addresses of the site owner's own pages (/press, /about, /company/team):
 * the rules only, shared by /admin → Pages and the server (lib/pages/site.ts).
 *
 * The page at an address is found by src/routes/$.tsx, the router's last
 * resort, so a page can never cover one of the app's own addresses; the list
 * here refuses those up front, instead of saving a page nobody could open.
 */

import { PLAN_STAGES, type PlanStage } from "./plan-stage";

export const SITE_PATH_MAX = 100;
export const SITE_PATH_PARTS = 3;

/** Addresses the app answers itself until the owner publishes a page there (src/routes/privacy.tsx). */
export const REPLACEABLE_PATHS: readonly string[] = ["privacy"];

/**
 * The addresses the two layouts of the plans of the site owner's pipelines are saved at (lib/pages/site.ts
 * clientPlanLayout), by whom a plan is for. /plan itself is where plans are found and started, and every
 * address under it is a plan (src/routes/plan).
 */
export const PLAN_LAYOUT_PATHS: Record<PlanStage, string> = { new: "plan", client: "plan/client" };

/** The plans' names that show the site's owner each layout with a made-up plan in it. */
const SAMPLES: Record<PlanStage, string> = { new: "0".repeat(32), client: "1".repeat(32) };

/** Whom the plans are for whose layout is saved at this path; null for any other page. */
export const layoutStage = (path: string): PlanStage | null => PLAN_STAGES.find((s) => PLAN_LAYOUT_PATHS[s] === path) ?? null;
/** The layout a plan's name is the sample of; null for any other name. Nobody can start a plan with one of these. */
export const sampleStage = (name: string): PlanStage | null => PLAN_STAGES.find((s) => SAMPLES[s] === name) ?? null;

/** Where a saved page is opened from /admin → Pages: its address, or the sample for a layout of plans. */
export function openSitePath(path: string): string {
	const stage = layoutStage(path);
	return stage ? `/plan/${SAMPLES[stage]}` : `/${path}`;
}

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
	"start", "storyline-invite", "team", "u", "ugc", "unlock", "upgrade", "upload", "worker", "workspace",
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
	if (!layoutStage(path) && RESERVED_PATHS.includes(parts[0])) return `/${parts[0]} is one of the app's own addresses. Choose another.`;
	return null;
}
