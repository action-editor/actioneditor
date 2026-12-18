/**
 * Google sign-in for the desktop app, through the person's own browser.
 *
 * Google refuses to sign people in inside an app's embedded window, and the
 * window's link guard would push Google's pages out to the browser halfway
 * through anyway. So the app runs the whole Google step in the browser and
 * takes back only the result:
 *
 *   1. The app catches the click on "Continue with Google" (/api/auth/google),
 *      makes a random verifier and keeps it in memory, and opens the same
 *      address in the browser with `next` pointing at the handoff page and
 *      the verifier's SHA-256 (the challenge) on it.
 *   2. After Google, the browser lands on /api/auth/desktop/handoff, signed
 *      in. The page signs a short-lived code naming the account and the
 *      challenge, and opens `actioneditor://sign-in?code=…`.
 *   3. The app posts the code and its verifier to /api/auth/desktop/exchange
 *      from its own window, which sets the window's session cookie.
 *
 * The code alone is useless: it takes the verifier, which never leaves the
 * app until the exchange. The app ignores a link it did not ask for.
 *
 * Pure, no imports: used by the desktop main process and the server routes.
 * Tested in test/desktop-sign-in.test.ts.
 */

export const DESKTOP_SIGN_IN_SCHEME = "actioneditor";
export const DESKTOP_SIGN_IN_HANDOFF_PATH = "/api/auth/desktop/handoff";
export const DESKTOP_SIGN_IN_EXCHANGE_PATH = "/api/auth/desktop/exchange";
/** Sent by the app with the exchange: a form on another site cannot add it. */
export const DESKTOP_SIGN_IN_HEADER = "x-action-editor-desktop";
/** How long a code, and the app's wait for one, lasts. */
export const DESKTOP_SIGN_IN_TTL_MS = 10 * 60 * 1000;

const GOOGLE_START_PATH = "/api/auth/google";
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9_-]{43,128}$/;
const CODE = /^[A-Za-z0-9_.-]{1,2048}$/;

/** A SHA-256 written in unpadded base64url. */
export function isSignInChallenge(value: unknown): value is string {
	return typeof value === "string" && CHALLENGE.test(value);
}

export function isSignInVerifier(value: unknown): value is string {
	return typeof value === "string" && VERIFIER.test(value);
}

/** Whether an address is the start of Google sign-in on this site. */
export function isGoogleSignInStart(url: string, siteOrigin: string): boolean {
	try {
		const u = new URL(url);
		return u.origin === siteOrigin && u.pathname.replace(/\/+$/, "") === GOOGLE_START_PATH;
	} catch {
		return false;
	}
}

/**
 * The address to open in the browser for a clicked Google link, and where the
 * person meant to go. Keeps the link's other choices (site, updates).
 */
export function googleInBrowserUrl(
	clicked: string,
	challenge: string,
): { url: string; next: string; site: string | null } | null {
	if (!isSignInChallenge(challenge)) return null;
	let u: URL;
	try {
		u = new URL(clicked);
	} catch {
		return null;
	}
	const next = u.searchParams.get("next") || "/app";
	const site = u.searchParams.get("site");
	const out = new URL(`${u.origin}${GOOGLE_START_PATH}`);
	for (const [key, value] of u.searchParams) if (key !== "next") out.searchParams.append(key, value);
	out.searchParams.set("next", `${DESKTOP_SIGN_IN_HANDOFF_PATH}?challenge=${challenge}`);
	return { url: out.toString(), next, site };
}

/** The link the handoff page opens. */
export function desktopSignInLink(code: string): string {
	return `${DESKTOP_SIGN_IN_SCHEME}://sign-in?code=${encodeURIComponent(code)}`;
}

/**
 * The code in an `actioneditor://sign-in?code=…` link. Null when the value is
 * not a sign-in link at all; "" when it is one but its code is unusable.
 */
export function readDesktopSignInLink(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 4096) return null;
	let link: URL;
	try {
		link = new URL(value);
	} catch {
		return null;
	}
	if (link.protocol !== `${DESKTOP_SIGN_IN_SCHEME}:` || link.hostname.toLowerCase() !== "sign-in") return null;
	const code = link.searchParams.get("code") ?? "";
	return CODE.test(code) ? code : "";
}
