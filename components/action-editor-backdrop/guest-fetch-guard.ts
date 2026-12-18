/**
 * The editor signed out on actioneditor.com (the guest editor, and the demo
 * behind the sign-up card) runs the real editor with nobody signed in. Every
 * call it would make to our API is answered here with a quiet 401, so a guest
 * can never read, write or spend anything on the server, whatever the
 * editor's effects try. Static files (templates, editor assets) and other
 * origins (model CDNs) pass through, as do `/api/guest/`, the routes
 * made for guests, and the few public reads listed below.
 *
 * The 401 body carries `guest: true`. The guard itself opens the sign-up
 * prompt for a call a guest clicked for: it installs after the root layout's
 * upgrade listener, so it wraps that watch and the watch never sees these
 * answers. Calls marked background (`x-ec-background: 1`), the ones effects
 * make on their own, are answered quietly, and so is every read (GET, HEAD):
 * a panel that opens loads its lists from a dozen effects, none of which a
 * guest asked for, and a prompt on each open teaches people to close it.
 * What a guest clicks for and the server must do is a write, and that asks.
 */

import { BACKGROUND_REQUEST_HEADER, requestSignup } from "@/lib/plan/upgrade-offers";

const GUEST_ERROR = JSON.stringify({ error: "Sign up free to use this.", guest: true });

/** One prompt per burst: a click that fans out into several calls asks once. */
const PROMPT_GAP_MS = 1_500;
let lastPromptAt = 0;

function isBackground(input: RequestInfo | URL, init?: RequestInit): boolean {
	try {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		return headers.get(BACKGROUND_REQUEST_HEADER) === "1";
	} catch {
		return false;
	}
}

function isRead(input: RequestInfo | URL, init?: RequestInit): boolean {
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	return method === "GET" || method === "HEAD";
}

/** Open the sign-up prompt for a blocked call, unless it was a read, background, or one just opened. */
export function promptForBlockedCall(input: RequestInfo | URL, init?: RequestInit, now = Date.now()): boolean {
	if (isBackground(input, init) || isRead(input, init)) return false;
	if (now - lastPromptAt < PROMPT_GAP_MS) return false;
	lastPromptAt = now;
	requestSignup("cloud_compute", "cloud");
	return true;
}

/**
 * Routes a guest may call: the guest routes, and the sign-in routes, which
 * exist for people who are not signed in yet. The login dialog on
 * actioneditor.com sits on this very backdrop, so "Email me a code" and the
 * password form post from under the guard.
 */
const GUEST_ALLOWED_PREFIXES = ["/api/guest/", "/api/auth/"];

/**
 * The site's public plugin directory, read when a guest presses Browse plugins
 * or installs from it: the list, the
 * site's block list and a plugin's file. The same any visitor of /plugins
 * reads; nothing about the guest is sent. Reads only.
 */
const GUEST_PUBLIC_READS = [/^\/api\/site\/plugins$/, /^\/api\/site\/plugins\/blocklist$/, /^\/api\/site\/plugins\/[a-z0-9][a-z0-9.-]{0,199}\/download$/];

/**
 * Training and community as any visitor sees them:
 * the courses and boards behind the rail's squares, free lessons, open boards,
 * and a locked one's sales page with its prices. `ae/` is the same from Action
 * Editor on another site. The server decides what a signed-out visitor may
 * read; nothing about the guest is sent. Reads only: posting needs an account.
 */
const GUEST_LEARN_READS =
	/^\/api\/(ae\/)?(training|training\/search|training\/(lessons|media)\/[0-9a-f-]{36}|community|community\/(boards|threads)\/[0-9a-f-]{36}|access\/offers)$/i;

/** Same-origin `/api/…` requests, other than the allowed routes: the only thing the guard stops. */
export function isGuestBlockedUrl(input: string, origin: string, method = "GET"): boolean {
	let url: URL;
	try {
		url = new URL(input, origin);
	} catch {
		return false;
	}
	if (url.origin !== origin || !url.pathname.startsWith("/api/")) return false;
	if (GUEST_ALLOWED_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return false;
	const read = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
	return !(read && (GUEST_LEARN_READS.test(url.pathname) || GUEST_PUBLIC_READS.some((route) => route.test(url.pathname))));
}

function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

/**
 * A blocked call another module may answer instead of the 401: the editor a
 * host opened sets one (integrations/wordpress/host/cloud-session.ts for WordPress) that passes
 * the routes taking a WordPress site session, with its header, while that
 * session exists, and returns null for everything else. Unset for a guest.
 */
export type GuestGuardPassThrough = (
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	realFetch: typeof window.fetch,
) => Promise<Response> | null;
let passThrough: GuestGuardPassThrough | null = null;

export function setGuestGuardPassThrough(next: GuestGuardPassThrough | null): void {
	passThrough = next;
}

let uninstall: (() => void) | null = null;

/** How many calls the guard has answered with the guest 401, so a caller can tell its work hit it. */
let blockedCalls = 0;

export function guestBlockedCalls(): number {
	return blockedCalls;
}

/**
 * Wrap fetch and sendBeacon until the returned function is called. Idempotent:
 * a second install returns the same uninstall. The demo backdrop never
 * uninstalls (its page is the sign-up card); the guest editor page does, on
 * unmount, so a later signed-in page in the same tab is not guarded.
 */
export function installGuestFetchGuard(opts: { quiet?: boolean } = {}): () => void {
	if (uninstall) return uninstall;
	if (typeof window === "undefined") return () => {};
	const origin = window.location.origin;
	const realFetch = window.fetch;
	const boundFetch = realFetch.bind(window);
	window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
		if (isGuestBlockedUrl(requestUrl(input), origin, init?.method ?? (input instanceof Request ? input.method : "GET"))) {
			const passed = passThrough?.(input, init, boundFetch);
			if (passed) return passed;
			blockedCalls++;
			if (!opts.quiet) promptForBlockedCall(input, init);
			return Promise.resolve(
				new Response(GUEST_ERROR, { status: 401, headers: { "Content-Type": "application/json" } }),
			);
		}
		return boundFetch(input, init);
	};
	const realBeacon = typeof navigator.sendBeacon === "function" ? navigator.sendBeacon : null;
	if (realBeacon) {
		const boundBeacon = realBeacon.bind(navigator);
		navigator.sendBeacon = (url: string | URL, data?: BodyInit | null) =>
			isGuestBlockedUrl(String(url), origin, "POST") ? true : boundBeacon(url, data);
	}
	uninstall = () => {
		window.fetch = realFetch;
		if (realBeacon) navigator.sendBeacon = realBeacon;
		uninstall = null;
	};
	return uninstall;
}

export function guestFetchGuardInstalled(): boolean {
	return uninstall !== null;
}
