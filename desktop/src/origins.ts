/**
 * The two places the app's window may be: the copy of the editor bundled into
 * the app, and the live site. Everything else opens in the system browser.
 */
import { DESKTOP_DEFAULT_PORT } from "../../lib/desktop/proxy-rules";
import { DEFAULT_SITE_ORIGIN } from "../../lib/desktop/site-choice";

export const LOCAL_PORT = Number(DESKTOP_DEFAULT_PORT);
export const LOCAL_ORIGIN = `http://127.0.0.1:${LOCAL_PORT}`;

/**
 * The live site: Action Editor's own unless the person chose another install
 * on the sign-in screen (site.ts). Set once at start, before any window opens
 * (main.ts; the preload from `desktop:info`); a new choice restarts the app.
 */
let live = DEFAULT_SITE_ORIGIN;

export function liveOrigin(): string {
	return live;
}

export function setLiveOrigin(origin: string): void {
	live = origin;
}

export function appOrigins(): readonly string[] {
	return [LOCAL_ORIGIN, live];
}

/** The origin of a URL, or null for anything that is not one. */
export function originOf(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

export function isAppOrigin(url: string | null | undefined): boolean {
	const origin = originOf(url);
	return origin !== null && appOrigins().includes(origin);
}

/** A request that stays on this computer (the bundled server, a helper, a blob or data URL). */
export function isLocalRequest(url: string): boolean {
	try {
		const u = new URL(url);
		if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ws:" && u.protocol !== "wss:") {
			return true;
		}
		return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
	} catch {
		return false;
	}
}

/** Only web links are handed to the system browser; never a file or an app scheme from a page. */
export function isExternalWebLink(url: string): boolean {
	try {
		const u = new URL(url);
		return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:";
	} catch {
		return false;
	}
}
