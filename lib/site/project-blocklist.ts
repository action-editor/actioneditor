/**
 * The Action Editor project's plugin block list, as this site gives it out at its own address
 * (app/desktop/plugin-blocklist.json): this site's pages and the desktop apps signed in to it ask
 * here, never the project's site.
 *
 * The project's own site gives out the file in the repository, lib/desktop/plugin-blocklist.json.
 * Any other site asks the project's for its list, at most once an hour and only when somebody asked
 * this one, and gives out the newer of that list and the file it was built with. While the project's
 * site does not answer, what was read last stands. So it does while somebody else's request is
 * reading: nobody waits for another request's read, which never ends when the host ends that request.
 */

import { PLUGIN_BLOCKLIST_PATH, type PluginBlocklist, parsePluginBlocklist } from "../desktop/plugin-blocklist";
import file from "../desktop/plugin-blocklist.json";
import { PROJECT_HOME } from "./project-home";

const BUILT_WITH = file as PluginBlocklist;

export const PROJECT_BLOCKLIST_EVERY_MS = 60 * 60 * 1000;
export const PROJECT_BLOCKLIST_RETRY_MS = 5 * 60 * 1000;

let read: PluginBlocklist | null = null;
let nextAt = 0;

async function readFromProject(fetcher: typeof fetch, now: number): Promise<void> {
	// First of all, so that only one reads.
	nextAt = now + PROJECT_BLOCKLIST_RETRY_MS;
	try {
		const res = await fetcher(`${PROJECT_HOME}${PLUGIN_BLOCKLIST_PATH}`, { signal: AbortSignal.timeout(5_000) });
		if (!res.ok) throw new Error(`it answered ${res.status}`);
		const parsed = parsePluginBlocklist(await res.text());
		if (!parsed.ok) throw new Error(parsed.error);
		read = parsed.list;
		nextAt = now + PROJECT_BLOCKLIST_EVERY_MS;
	} catch (err) {
		console.warn("[plugins] the project's block list could not be read:", err instanceof Error ? err.message : err);
	}
}

/** The list as of now. `ownFile`: this is the project's own site, which asks nobody. */
export async function projectBlocklist(ownFile: boolean, fetcher: typeof fetch = fetch, now = Date.now()): Promise<PluginBlocklist> {
	if (ownFile) return BUILT_WITH;
	if (now >= nextAt) await readFromProject(fetcher, now);
	return read && read.updated >= BUILT_WITH.updated ? read : BUILT_WITH;
}
