import { createHash, randomBytes } from "node:crypto";
import { app, type BrowserWindow, shell } from "electron";
import {
	DESKTOP_SIGN_IN_EXCHANGE_PATH,
	DESKTOP_SIGN_IN_HEADER,
	DESKTOP_SIGN_IN_TTL_MS,
	googleInBrowserUrl,
	isGoogleSignInStart,
	readDesktopSignInLink,
} from "../../lib/desktop/sign-in-link";
import { log } from "./log";
import { liveOrigin } from "./origins";

/**
 * Google sign-in in the person's browser, handed back to the app
 * (lib/desktop/sign-in-link.ts). Google will not sign anyone in inside the
 * app's window, so a click on "Continue with Google" opens the browser
 * instead, and `actioneditor://sign-in?code=…` brings the result back.
 */

let pending: { verifier: string; next: string; site: string | null; at: number } | null = null;

/** For a click on the site's Google sign-in: open it in the browser. False for any other address. */
export function startGoogleSignInInBrowser(url: string): boolean {
	if (!isGoogleSignInStart(url, liveOrigin())) return false;
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const plan = googleInBrowserUrl(url, challenge);
	if (!plan) return false;
	pending = { verifier, next: plan.next, site: plan.site, at: Date.now() };
	void shell.openExternal(plan.url);
	log("sign-in", "Google sign-in opened in the browser");
	return true;
}

/**
 * For an opened `actioneditor://` link: when it is a sign-in link, finish the
 * sign-in the app started and return true. False for any other link.
 */
export function finishGoogleSignIn(link: string, win: BrowserWindow | null): boolean {
	const code = readDesktopSignInLink(link);
	if (code === null) return false;
	const waiting = pending;
	if (!code || !waiting || Date.now() - waiting.at > DESKTOP_SIGN_IN_TTL_MS) {
		log("sign-in", "a sign-in link the app was not waiting for: ignored");
		return true;
	}
	if (!win || win.isDestroyed()) {
		log("sign-in", "sign-in link arrived with no window open: ignored");
		return true;
	}
	pending = null;
	const form = new URLSearchParams({ code, verifier: waiting.verifier, next: waiting.next });
	if (waiting.site) form.set("site", waiting.site);
	void win.loadURL(`${liveOrigin()}${DESKTOP_SIGN_IN_EXCHANGE_PATH}`, {
		postData: [{ type: "rawData", bytes: Buffer.from(form.toString()) }],
		extraHeaders: `Content-Type: application/x-www-form-urlencoded\n${DESKTOP_SIGN_IN_HEADER}: sign-in`,
	});
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
	if (process.platform === "darwin") app.focus({ steal: true });
	log("sign-in", "Google sign-in handed back from the browser");
	return true;
}
