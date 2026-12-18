/**
 * The popup that links a member's account on a remote source (Action Editor,
 * or another site the owner allowed) to this site and, for a product, goes on
 * to pay for it there (`<link base>/start`: /api/ae/link/start, or
 * /api/ae/@<host>/link/start). When it
 * closes, `onClosed` reloads what may have opened. No polling of any server:
 * only the window is watched.
 *
 * The link base comes from the source's id alone (`learnLinkBase`,
 * lib/learn/sources.ts): nothing here names a site.
 * The server picks the site from the base and sends the product on to it
 * (lib/learn/remote-link.ts for `remote:<host>`).
 */

import { ACTION_EDITOR_SOURCE, type LearnSource, learnLinkBase, remoteLearnSourceHost } from "@/lib/learn/sources";

const FEATURES = "popup=yes,width=520,height=760";

/**
 * The host to name a remote source by, or null for Action Editor (named by
 * its own messages) and for this site.
 */
export function learnRemoteHost(source: LearnSource | null | undefined): string | null {
	return remoteLearnSourceHost(source);
}

/** Opens the popup for `source`'s site (Action Editor's when none is given). False when the browser blocked it, or the source has no link. */
export function openLearnPopup(product: string | null, onClosed: () => void, source: LearnSource = ACTION_EDITOR_SOURCE): boolean {
	const base = learnLinkBase(source);
	if (!base) return false;
	const url = `${base}/start${product ? `?product=${encodeURIComponent(product)}` : ""}`;
	const host = learnRemoteHost(source);
	// One window per site: linking one never takes over another's.
	const popup = window.open(url, host ? `ae-learn-link-${host}` : "ae-learn-link", FEATURES);
	if (!popup) return false;
	const timer = window.setInterval(() => {
		if (!popup.closed) return;
		window.clearInterval(timer);
		onClosed();
	}, 700);
	return true;
}

/** Unlinks the member's account on `source`'s site (Action Editor's when none is given) from this site. */
export async function unlinkLearnSource(source: LearnSource = ACTION_EDITOR_SOURCE): Promise<boolean> {
	const base = learnLinkBase(source);
	if (!base) return false;
	const res = await fetch(base, { method: "DELETE", credentials: "same-origin" }).catch(() => null);
	return Boolean(res?.ok);
}
