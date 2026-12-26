/**
 * A public page read by the person's own cloud machine.
 *
 * Our server reads no website. The owner's open tab or desktop app does
 * (lib/rss/tab-fetch.ts), and when that cannot, their own Hugging Face Space
 * (lib/fleet/own-cloud.ts) is asked: it opens the page in its own Chromium
 * (`/control/render-public-page`, workers/ai-image-video/src/render-public-page.mjs)
 * and hands back the HTML. Only a machine that is up and that its owner
 * linked is asked; none of our boxes is.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { OWN_CLOUD_REDIRECT, OWN_SPACE_TURNED_AWAY, type OwnCloudTarget, ownCloudHeaders, spaceTurnedAway } from "@/lib/fleet/own-cloud-hosts";
import { freeFetchError } from "@/lib/rss/poll";

/** The HTML at an address, or null when the machine could not read it. Throws when their private Space let no call in. */
export type PageReader = (url: string) => Promise<string | null>;

/** How long the person's own machine has to open one page. */
export const OWN_MACHINE_PAGE_MS = 25_000;

export interface OwnMachineDeps {
	targets?: (supabase: SupabaseClient, userId: string) => Promise<OwnCloudTarget[]>;
	/** Asks their sleeping machine to start and gives the sentence to show (own-cloud.ts startOwnCloudControl). */
	start?: (supabase: SupabaseClient, userId: string) => Promise<string | null>;
	fetchImpl?: typeof fetch;
}

/** A reader over the owner's machines that are up, or null when there is none. */
export async function ownMachineReader(
	supabase: SupabaseClient,
	userId: string,
	deps: OwnMachineDeps = {},
): Promise<PageReader | null> {
	const targets = await (deps.targets ?? (async (s, u) => (await import("@/lib/fleet/own-cloud")).ownCloudControlTargets(s as never, u)))(supabase, userId).catch(() => []);
	if (targets.length === 0) return null;
	const fetchImpl = deps.fetchImpl ?? fetch;
	return async (url) => {
		let turnedAway = false;
		for (const target of targets) {
			try {
				const res = await fetchImpl(`${target.url.replace(/\/$/, "")}/control/render-public-page`, {
					method: "POST",
					headers: ownCloudHeaders(target),
					body: JSON.stringify({ url }),
					redirect: OWN_CLOUD_REDIRECT,
					signal: AbortSignal.timeout(OWN_MACHINE_PAGE_MS),
				});
				if (spaceTurnedAway(res)) {
					turnedAway = true;
					continue;
				}
				const data = (await res.json().catch(() => ({}))) as { html?: unknown };
				if (res.ok && typeof data.html === "string" && data.html.trim()) return data.html;
			} catch {
				// The next machine, if there is one.
			}
		}
		if (turnedAway) throw new Error(OWN_SPACE_TURNED_AWAY);
		return null;
	};
}

/** What a person is told when nothing of theirs was there to read a website. */
export const NO_READER_FOR_WEBSITE = freeFetchError("website", false);

/** What a person is told when their tab was refused by the site and no other reader of theirs is up. */
export const TAB_REFUSED_WEBSITE = freeFetchError("website", true);

/**
 * What to say when a person asked for a website to be read and no reader of theirs is up. A sleeping
 * machine of theirs is asked to start, and the sentence says that instead.
 */
export async function noWebsiteReader(supabase: SupabaseClient, userId: string, tabTried = false, deps: OwnMachineDeps = {}): Promise<string> {
	const start = deps.start ?? (async (s, u) => (await import("@/lib/fleet/own-cloud")).startOwnCloudControl(s as never, u));
	return (await start(supabase, userId).catch(() => null)) ?? (tabTried ? TAB_REFUSED_WEBSITE : NO_READER_FOR_WEBSITE);
}
