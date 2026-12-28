/**
 * The sign-up window a new visitor meets on the site (components/guest-editor/guest-welcome.tsx):
 * shown once per browser, over the front door or the guest editor. Where it is used, the account
 * panel does not also open on its own (AccountHub). Browser-safe.
 */
import { guestPanelDismissed } from "@/lib/editor/session";

/** localStorage: set once the window was answered or closed. */
export const GUEST_WELCOME_KEY = "ec.guest.welcome";

let used = false;

/** This page has the window; called before the editor mounts. */
export function claimGuestWelcome(): void {
	used = true;
}

export function guestWelcomeHere(): boolean {
	return used;
}

/** Answered before, or closed the account panel it took the place of. Blocked storage counts as seen, or it would return on every page. */
export function guestWelcomeSeen(): boolean {
	try {
		return guestPanelDismissed() || Boolean(window.localStorage.getItem(GUEST_WELCOME_KEY));
	} catch {
		return true;
	}
}

export function markGuestWelcomeSeen(): void {
	try {
		window.localStorage.setItem(GUEST_WELCOME_KEY, String(Date.now()));
	} catch {
		/* private mode: closed for this page only */
	}
}
