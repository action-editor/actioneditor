/**
 * Which site the desktop app signs in to. The one its build names by default; on
 * the sign-in screen a person can name another install (a site run on
 * HighLevel AI Studio or anywhere else), and the app keeps that choice in its
 * settings folder (desktop/src/site.ts).
 *
 * The chosen site's pages get the app's bridge (`window.actionEditorDesktop`),
 * like Action Editor's own, so the app asks before it switches and checks the
 * address is an Action Editor install (`/.well-known/action-editor`).
 *
 * Pure. Tested in test/desktop-site-choice.test.ts.
 */

/**
 * The site the app opens until a person names another: the build's own choice
 * (`AE_DESKTOP_DEFAULT_SITE`, read when the app is built), else the project's site.
 */
import { PROJECT_HOME } from "../site/project-home";
export const DEFAULT_SITE_ORIGIN: string = builtDefaultSite() ?? PROJECT_HOME;

function builtDefaultSite(): string | null {
	const raw = typeof process !== "undefined" ? process.env.AE_DESKTOP_DEFAULT_SITE : undefined;
	return raw ? siteOriginFrom(raw) : null;
}

/** Where an install says what it offers (app/.well-known/action-editor). */
export const SITE_DESCRIPTOR_PATH = "/.well-known/action-editor";

/**
 * The origin a typed address names: `example.com`, `https://example.com/login`
 * and `example.com/` all give `https://example.com`. Null for anything that is
 * not an https web address with a host (no user name, no password, no plain
 * http, no IP-less oddities like `localhost`).
 */
export function siteOriginFrom(input: unknown): string | null {
	if (typeof input !== "string") return null;
	const text = input.trim();
	if (!text || text.length > 2048 || /\s/.test(text)) return null;
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
	let url: URL;
	try {
		url = new URL(withScheme);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username || url.password) return null;
	// A real host name: has a dot, or is a bracketed IPv6 address.
	if (!url.hostname.includes(".") && !url.hostname.startsWith("[")) return null;
	return url.origin;
}

/** The saved choice read back: the origin, or null for none or a broken one (the default then applies). */
export function savedSiteOrigin(json: unknown): string | null {
	if (!json || typeof json !== "object") return null;
	return siteOriginFrom((json as { site?: unknown }).site);
}

/** The host to show a person: `www.actioneditor.com`, not the whole origin. */
export function siteLabel(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
}

/**
 * Whether an install's descriptor reply is Action Editor's: manifest version 1
 * and an `api` address on the same site it was read from.
 */
export function looksLikeActionEditorSite(body: unknown, origin: string): boolean {
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	const d = body as { manifestVersion?: unknown; api?: unknown };
	return d.manifestVersion === 1 && siteOriginFrom(d.api) === origin;
}
