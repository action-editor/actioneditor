/**
 * The WordPress site this editor tab was opened from, if any. Set once by the
 * WordPress host page (/host/editor) and read by the parts of the editor that
 * behave differently there: a finished export goes to the site's Media
 * Library instead of this computer.
 *
 * Browser-only module state, like the editor session mode: one tab, one site.
 *
 * ── Contract with the WordPress plugin (cloud work) ─────────────────────────
 *
 * Address the plugin opens (fragment, never sent to any server):
 *
 *     /host/editor#rest=<REST base>&token=<64 hex site session>&attachment=<id>&site=<name>[&launch=<launch token>]
 *
 *   rest, token, attachment, site   as before (./site-client.ts).
 *   launch   OPTIONAL. A launch token signed by the site, exactly the format in
 *            integrations/hosts/launch-token.ts (base64url(JSON) "." base64url(Ed25519
 *            signature), purpose absent or "launch", aud = the editor origin,
 *            exp ≤ iat + 300, single use by jti). Without it the editor is the
 *            free, in-browser editor it is today and makes no call to
 *            /api/hosts/*.
 *
 * With `launch`, the editor (./cloud-session.ts):
 *   1. POSTs it once to /api/hosts/launch (same origin) and keeps the
 *      answer's `sessionToken` in memory and in this tab's sessionStorage; the
 *      launch token itself is never stored and is taken out of the address.
 *   2. Sends the token in the `sessionHeader` header ("X-AE-Host-Session") only
 *      to the same-origin routes in integrations/hosts/cloud-routes.ts.
 *   3. On a reload of the same tab, reuses the stored session until
 *      `sessionExpiresAt` (less a minute); after that, and once after a 401
 *      from an allowed route, asks the site for a new launch token:
 *
 *        POST {rest}/launch-token
 *          headers  X-ActionEditor-Token: <token from the fragment>
 *                   Content-Type: application/json
 *          body     {} or { "tier": "free" | "site" | "own" }  (a request only:
 *                   the site signs the tier its settings allow; the editor asks
 *                   for "own" after the person linked their account)
 *          200      { "token": "<launch token>" }   (fresh jti, for the user of
 *                   that site session)
 *          401/403  the site session ended or the user may not → free tier
 *          404      no such route (an older plugin) → free tier, no retry
 *
 *   4. "Use my Action Editor account" asks the site for a link token:
 *
 *        POST {rest}/link-token
 *          headers  as above
 *          body     {}
 *          200      { "token": "<link token>" }   (integrations/hosts/link.ts format:
 *                   purpose "link", tier "own", optional name)
 *          404      no such route → the editor says the site cannot link yet
 *
 *      then hands it to ./link-account.ts (POST /api/hosts/link/start) and
 *      opens the confirm page in a new top-level window. When this tab gets
 *      focus again it asks the site for a launch token with { tier: "own" }.
 *
 *   Both site routes answer JSON with CORS for the editor origin, like the
 *   plugin's other routes, and identify the user only by X-ActionEditor-Token.
 */

import { clearStoredWpCloud } from "./cloud-session";
import { getWpProjectSync } from "./project-sync";
import { parseWpLaunch, type WpLaunch, type WpMediaItem, type WpSession, type WpSiteClient } from "./site-client";

export interface WpHost {
	launch: WpLaunch;
	session: WpSession;
	client: WpSiteClient;
}

let host: WpHost | null = null;

export function setWpHost(next: WpHost | null): void {
	host = next;
}

export function getWpHost(): WpHost | null {
	return host;
}

const LAUNCH_KEY = "ec.wp.launch";
/** The launch read from this page's own address (with its launch token), for a remount of the same page. */
let launchFromAddress: WpLaunch | null = null;
const OPENED_KEY = "ec.wp.opened";

/**
 * The launch the site handed this tab. Read from the address fragment the
 * first time, then kept for the tab (sessionStorage) and taken out of the
 * address, so a reload or a move to another template keeps the site and the
 * token never sits in the address bar or the history.
 */
export function readWpLaunch(): WpLaunch | null {
	if (typeof window === "undefined") return null;
	const fromHash = parseWpLaunch(window.location.hash);
	if (fromHash) {
		try {
			// A new launch from the site replaces any cloud session this tab kept.
			clearStoredWpCloud(window.sessionStorage);
			// The launch token is single use: it is posted once and never kept.
			const { launchToken: _once, ...kept } = fromHash;
			window.sessionStorage.setItem(LAUNCH_KEY, JSON.stringify(kept));
		} catch {
			// Storage refused (a locked-down frame): the launch lasts until a reload.
		}
		window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
		launchFromAddress = fromHash;
		return fromHash;
	}
	// The same page asking again (a remount): the launch read a moment ago, with its launch token, still applies.
	if (launchFromAddress) return launchFromAddress;
	try {
		const kept = window.sessionStorage.getItem(LAUNCH_KEY);
		if (!kept) return null;
		const launch = JSON.parse(kept) as WpLaunch;
		return typeof launch?.rest === "string" && /^[a-f0-9]{64}$/.test(launch.token ?? "") ? launch : null;
	} catch {
		return null;
	}
}

/** Which local template this launch already opened, so a reload returns to it instead of starting over. */
export function readWpOpenedTemplate(launch: WpLaunch): string | null {
	try {
		const kept = JSON.parse(window.sessionStorage.getItem(OPENED_KEY) ?? "null") as {
			launch?: string;
			templateId?: string;
		} | null;
		return kept?.launch === launch.token.slice(0, 16) && kept.templateId ? kept.templateId : null;
	} catch {
		return null;
	}
}

export function rememberWpOpenedTemplate(launch: WpLaunch, templateId: string): void {
	try {
		window.sessionStorage.setItem(OPENED_KEY, JSON.stringify({ launch: launch.token.slice(0, 16), templateId }));
	} catch {
		// Without storage a reload starts a fresh project from the same file.
	}
}

/**
 * Tell the page that opened or frames this editor that a file was saved. A
 * hint only: the site also learns it by asking its own REST route, because a
 * window opened from an isolated page has no opener to tell.
 */
export function announceWpExport(item: WpMediaItem): void {
	if (typeof window === "undefined") return;
	const message = { type: "actioneditor:exported", attachmentId: item.id, url: item.url };
	let target = "*";
	try {
		if (host) target = new URL(host.launch.rest).origin;
	} catch {
		// Keep the wildcard: the message carries nothing the site did not already hold.
	}
	try {
		window.opener?.postMessage(message, target);
		if (window.parent !== window) window.parent.postMessage(message, target);
	} catch {
		// The opener is gone or isolated.
	}
}

/** Save a finished export to the site's Media Library. */
export async function saveExportToWp(
	blob: Blob,
	filename: string,
	onProgress?: (sent: number, total: number) => void,
): Promise<WpMediaItem> {
	if (!host) throw new Error("This editor was not opened from a WordPress site.");
	const saved = await host.client.upload(blob, filename, {
		source: host.session.attachment?.id ?? 0,
		// The site project this export came from, when the editor has one open.
		project: getWpProjectSync()?.getState().binding?.projectId ?? 0,
		onProgress,
	});
	announceWpExport(saved);
	return saved;
}
