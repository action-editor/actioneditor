/**
 * A tab that loaded before a deploy can ask for chunks the new
 * deploy no longer has. Those errors are fixed by a reload, so an error boundary
 * that catches one reloads the page itself, once: a marker in sessionStorage
 * stops a loop when the reload does not help, and expires so a later deploy can
 * reload again.
 *
 * When the browser itself kept the missing file's 404, that reload gets it
 * again: the mark below lets the script in the page's head fetch the file anew
 * and reload once more (lib/util/missing-asset-recovery.ts).
 */

import { PAGE_FAILED_GLOBAL } from "./missing-asset-recovery";

const STALE_DEPLOY_PATTERNS = [
	/ChunkLoadError/i,
	/Loading (CSS )?chunk [\w-]+ failed/i,
	/Failed to fetch dynamically imported module/i,
	/error loading dynamically imported module/i,
	/Importing a module script failed/i,
	/Failed to load chunk/i,
];

const MARKER = "ec_stale_deploy_reload_at";
const RETRY_AFTER_MS = 60_000;

export function isStaleDeployError(thrown: unknown): boolean {
	try {
		const error = (thrown ?? {}) as { name?: unknown; message?: unknown };
		const text = `${typeof error.name === "string" ? error.name : ""} ${
			typeof error.message === "string" ? error.message : String(thrown)
		}`;
		return STALE_DEPLOY_PATTERNS.some((re) => re.test(text));
	} catch {
		return false;
	}
}

/** Reload once for a stale-deploy error. Returns true when a reload was started. */
export function reloadOnceForStaleDeploy(
	thrown: unknown,
	storage: Pick<Storage, "getItem" | "setItem"> | null = typeof window !== "undefined"
		? window.sessionStorage
		: null,
	reload: () => void = () => window.location.reload(),
	now: number = Date.now(),
): boolean {
	if (!isStaleDeployError(thrown)) return false;
	if (typeof window !== "undefined") (window as unknown as Record<string, unknown>)[PAGE_FAILED_GLOBAL] = Date.now();
	try {
		const last = Number(storage?.getItem(MARKER) ?? 0);
		if (last && now - last < RETRY_AFTER_MS) return false;
		storage?.setItem(MARKER, String(now));
	} catch {
		// Without storage a second failure could not be told apart from the
		// first, so a reload could loop: show the error page instead.
		return false;
	}
	reload();
	return true;
}
