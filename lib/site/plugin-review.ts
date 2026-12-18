/**
 * The rules of a site's plugin directory that need no database:
 * who
 * may submit, what changed between two versions for the reviewer, and the
 * site's own block list. Pure. Tested in test/plugin-review.test.ts.
 */

import { PLUGIN_BLOCK_REASON_MAX, PLUGIN_BLOCKLIST_VERSION, PLUGIN_SITE_BLOCKLIST_PATH, type PluginBlocklist } from "../desktop/plugin-blocklist";
import type { PluginSubmissions } from "./plugin-directory";

export const PLUGIN_SUBMISSION_MODES: readonly PluginSubmissions[] = ["off", "members", "anyone"];
/** Submissions waiting for review, at most. Past it new ones are refused until the owner works through the queue. */
export const PLUGIN_QUEUE_MAX = 100;
export const PLUGIN_REVIEW_NOTE_MAX = 1000;
export const PLUGIN_BLOCKLIST_SITE_PATH = PLUGIN_SITE_BLOCKLIST_PATH;

/** Who is submitting: an account of this site (or none), and whether it owns the site. */
export interface PluginSubmitter {
	userId: string | null;
	owner: boolean;
}

/**
 * Whether this person may put a file into the directory. The owner always
 * may, and what the owner submits is approved at once: the owner is the
 * reviewer. Everyone else's goes into the queue.
 */
export function submissionRefusal(mode: PluginSubmissions, who: PluginSubmitter): "closed" | "signIn" | null {
	if (who.owner) return null;
	if (mode === "off") return "closed";
	if (mode === "members" && !who.userId) return "signIn";
	return null;
}

export interface ReviewedFile {
	path: string;
	size: number;
}

export interface VersionDiff {
	/** Permissions this version asks for that the last approved one did not. */
	permissionsAdded: string[];
	permissionsRemoved: string[];
	filesAdded: string[];
	filesRemoved: string[];
	/** Same path, different size. A file with the same size may still have changed: the hash of the whole file says so. */
	filesResized: string[];
	/** Nothing approved before: everything is new. */
	first: boolean;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function reviewedFiles(value: unknown): ReviewedFile[] {
	if (!Array.isArray(value)) return [];
	const out: ReviewedFile[] = [];
	for (const item of value) {
		const f = item as Partial<ReviewedFile> | null;
		if (f && typeof f.path === "string" && typeof f.size === "number") out.push({ path: f.path, size: f.size });
	}
	return out;
}

/** What the reviewer should look at: this version against the last approved one. */
export function versionDiff(
	before: { permissions: unknown; files: unknown } | null,
	after: { permissions: unknown; files: unknown },
): VersionDiff {
	const nowPerms = strings(after.permissions);
	const nowFiles = reviewedFiles(after.files);
	if (!before) {
		return { permissionsAdded: nowPerms, permissionsRemoved: [], filesAdded: nowFiles.map((f) => f.path), filesRemoved: [], filesResized: [], first: true };
	}
	const thenPerms = strings(before.permissions);
	const thenFiles = new Map(reviewedFiles(before.files).map((f) => [f.path, f.size]));
	const nowMap = new Map(nowFiles.map((f) => [f.path, f.size]));
	return {
		permissionsAdded: nowPerms.filter((p) => !thenPerms.includes(p)),
		permissionsRemoved: thenPerms.filter((p) => !nowPerms.includes(p)),
		filesAdded: [...nowMap.keys()].filter((p) => !thenFiles.has(p)),
		filesRemoved: [...thenFiles.keys()].filter((p) => !nowMap.has(p)),
		filesResized: [...nowMap].filter(([p, size]) => thenFiles.has(p) && thenFiles.get(p) !== size).map(([p]) => p),
		first: false,
	};
}

/**
 * The site's own block list, in the same form as Action Editor's
 * (lib/desktop/plugin-blocklist.ts): the plugins its owner blocked, by id. A
 * rejected version is only left out of the directory; it is not blocked, so
 * its developer's own copy keeps working.
 */
export function siteBlocklist(plugins: readonly { id: string; status: string; status_reason: string | null; updated_at: string }[]): PluginBlocklist {
	const blocked = plugins.filter((p) => p.status === "blocked");
	const updated = blocked.map((p) => p.updated_at).sort().pop() ?? "";
	return {
		version: PLUGIN_BLOCKLIST_VERSION,
		updated: updated.slice(0, 40),
		blocked: blocked.map((p) => ({ id: p.id, reason: (p.status_reason ?? "").slice(0, PLUGIN_BLOCK_REASON_MAX) })),
	};
}

/** What the owner may do to a plugin or one of its versions. */
export type ReviewAction = "approve" | "reject" | "list" | "unlist" | "block" | "unblock";
export const REVIEW_ACTIONS: readonly ReviewAction[] = ["approve", "reject", "list", "unlist", "block", "unblock"];
/** Actions on one version; the rest act on the plugin. */
export function actsOnVersion(action: ReviewAction): boolean {
	return action === "approve" || action === "reject";
}
