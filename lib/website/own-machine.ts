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
import { freeFetchError } from "@/lib/rss/poll";

/** The HTML at an address, or null when the machine could not read it. */
export type PageReader = (url: string) => Promise<string | null>;

/** How long the person's own machine has to open one page. */
export const OWN_MACHINE_PAGE_MS = 25_000;

export interface OwnMachineDeps {
	targets?: (supabase: SupabaseClient, userId: string) => Promise<{ instanceId: string; url: string; token: string }[]>;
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
		for (const target of targets) {
			try {
				const res = await fetchImpl(`${target.url.replace(/\/$/, "")}/control/render-public-page`, {
					method: "POST",
					headers: { Authorization: `Bearer ${target.token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ url }),
					// The person's own Space answers what its owner makes it answer:
					// a redirect from it is an error, never followed elsewhere.
					redirect: "error",
					signal: AbortSignal.timeout(OWN_MACHINE_PAGE_MS),
				});
				const data = (await res.json().catch(() => ({}))) as { html?: unknown };
				if (res.ok && typeof data.html === "string" && data.html.trim()) return data.html;
			} catch {
				// The next machine, if there is one.
			}
		}
		return null;
	};
}

/** What a person is told when nothing of theirs was there to read a website. */
export const NO_READER_FOR_WEBSITE = freeFetchError("website", false);

/** What a person is told when their tab was refused by the site and no other reader of theirs is up. */
export const TAB_REFUSED_WEBSITE = freeFetchError("website", true);
