/**
 * The landing page on actioneditor.com's front door
 * (components/guest-editor/guest-landing.tsx): whether it is showing, and what
 * closes it. Shared by the server component, which prints the script that
 * hides a closed page before the first paint, the buttons that close it, and
 * the account panel, which waits for it. Browser-safe: nothing here imports
 * server code.
 *
 * Open, the page is copy with the editor in a frame. Closed, the copy is gone
 * and the editor is the whole window.
 */

import { GUEST_PANEL_KEY } from "@/lib/editor/session";

/** localStorage: set once the page is closed; it stays closed on this browser. */
export const GUEST_LANDING_KEY = "ec.guest.landing";

/** On <html>: "closed" hides the copy and gives the editor the window (guest-landing-css.ts). */
export const GUEST_LANDING_ATTR = "data-guest-landing";

/** On the page itself, so it can be found in the document. */
export const GUEST_LANDING_BOX_ATTR = "data-guest-landing-box";

/** On the frame the editor sits in. */
export const GUEST_LANDING_STAGE_ATTR = "data-guest-landing-stage";

/** actioneditor.com/#about shows the page again, closed before or not. */
export const GUEST_LANDING_HASH = "#about";

/** Sent on window when the page is closed. The account panel opens after it. */
export const GUEST_LANDING_CLOSED_EVENT = "ec-guest-landing-closed";

/**
 * Runs in the page's HTML, ahead of the copy, so a browser that closed it once
 * never sees it flash. A guest from before the page existed (one who closed
 * the account panel) is not shown it either. Storage that throws (Safari
 * private mode) leaves it open. The copy is always in the HTML, hidden or not.
 */
export const GUEST_LANDING_BOOT_SCRIPT = `try{if(location.hash!=="${GUEST_LANDING_HASH}"&&(localStorage.getItem("${GUEST_LANDING_KEY}")||localStorage.getItem("${GUEST_PANEL_KEY}")))document.documentElement.setAttribute("${GUEST_LANDING_ATTR}","closed")}catch(e){}`;

/** The same decision as the script, for a page reached without a full load. */
export function guestLandingSeen(): boolean {
	if (typeof window === "undefined") return false;
	try {
		return (
			window.location.hash !== GUEST_LANDING_HASH &&
			Boolean(window.localStorage.getItem(GUEST_LANDING_KEY) || window.localStorage.getItem(GUEST_PANEL_KEY))
		);
	} catch {
		// Storage blocked (Safari private mode): show it; closing still hides it for this visit.
		return false;
	}
}

/** Whether the page is in this document and showing. False on the server and on every page without it. */
export function guestLandingOpen(): boolean {
	if (typeof document === "undefined") return false;
	return (
		document.documentElement.getAttribute(GUEST_LANDING_ATTR) !== "closed" &&
		document.querySelector(`[${GUEST_LANDING_BOX_ATTR}]`) !== null
	);
}

/**
 * The editor's frame changed size without the window doing so. The editor
 * measures itself on a window resize, so it is told with one.
 */
function editorFrameResized(): void {
	window.dispatchEvent(new Event("resize"));
}

/** Hide the copy without remembering it: for a browser that already closed it. */
export function hideGuestLanding(): void {
	document.documentElement.setAttribute(GUEST_LANDING_ATTR, "closed");
	editorFrameResized();
}

/** Show the copy again (actioneditor.com/#about). */
export function showGuestLanding(): void {
	document.documentElement.removeAttribute(GUEST_LANDING_ATTR);
	editorFrameResized();
}

/** Note in this browser that the page was closed, so the front door opens the editor. */
export function rememberGuestLandingClosed(): void {
	try {
		window.localStorage.setItem(GUEST_LANDING_KEY, String(Date.now()));
	} catch {
		/* private mode: closed for this visit only */
	}
}

/** Close the page: the editor takes the window, this browser remembers, and the editor is told. */
export function closeGuestLanding(): void {
	rememberGuestLandingClosed();
	hideGuestLanding();
	window.dispatchEvent(new Event(GUEST_LANDING_CLOSED_EVENT));
}

/**
 * Where a click, a focus or a key landed: in the editor's frame, in something
 * attached outside the landing page altogether (the editor's menus and
 * dialogs, the app's own notices), or on the page's copy. With nothing
 * focused a key lands on <body>, which is nowhere in particular: the page's.
 */
export function guestLandingPlace(target: EventTarget | null): "frame" | "outside" | "page" {
	const el = target as Element | null;
	if (!el || typeof el.closest !== "function") return "page";
	if (el.closest(`[${GUEST_LANDING_STAGE_ATTR}]`)) return "frame";
	if (el === document.body || el === document.documentElement) return "page";
	return el.closest(`[${GUEST_LANDING_BOX_ATTR}]`) ? "page" : "outside";
}

/** Whether at least a quarter of what the window could show of the editor's frame is on screen. */
export function guestLandingFrameInView(frame: { top: number; bottom: number }, windowHeight: number): boolean {
	const shown = Math.min(frame.bottom, windowHeight) - Math.max(frame.top, 0);
	return shown >= Math.min(frame.bottom - frame.top, windowHeight) / 4;
}

/**
 * Keeps the page a page while the editor runs inside it. Returns the undo.
 *
 * The editor's shortcuts take the keyboard for the whole window (Space plays,
 * the arrows step a frame, Delete deletes), which would leave a reader unable
 * to scroll the page with the keys, and pressing them at an editor they are
 * not looking at. So while the page is open the editor gets no key until it
 * is in use: after a click or a focus inside it, and until one on the page's
 * copy. In use, it gets the keys while a fair part of its frame is on screen,
 * or while the focus is in one of its menus or dialogs. The listener is on
 * window in the capture phase, ahead of the editor's own (the shortcut service
 * listens on document), and only stops the event going further: nothing is
 * cancelled, so the browser still scrolls the page, moves the focus and types
 * into a field. Clicks and the wheel are left alone: the editor only scrolls
 * what is under the pointer.
 *
 * It also keeps a closed page closed after an in-app navigation here (the
 * script in the HTML only runs on a full load), and shows the page again when
 * the address becomes #about.
 */
export function watchGuestLanding(): () => void {
	if (guestLandingSeen()) hideGuestLanding();
	const stage = document.querySelector(`[${GUEST_LANDING_STAGE_ATTR}]`);
	let editorInUse = false;
	// A focus before the first click or key is the editor's own doing as it loads, not the reader's.
	let readerActed = false;
	const onPress = (event: Event) => {
		readerActed = true;
		editorInUse = guestLandingPlace(event.target) !== "page";
	};
	const onFocus = (event: Event) => {
		if (readerActed) editorInUse = guestLandingPlace(event.target) !== "page";
	};
	const onKey = (event: Event) => {
		readerActed = true;
		if (!guestLandingOpen() || guestLandingPlace(event.target) === "outside") return;
		const inView = stage ? guestLandingFrameInView(stage.getBoundingClientRect(), window.innerHeight) : false;
		if (!editorInUse || !inView) event.stopImmediatePropagation();
	};
	const onHash = () => {
		if (window.location.hash === GUEST_LANDING_HASH) showGuestLanding();
	};
	const keys = ["keydown", "keypress", "keyup"] as const;
	window.addEventListener("pointerdown", onPress, true);
	window.addEventListener("focusin", onFocus, true);
	for (const type of keys) window.addEventListener(type, onKey, true);
	window.addEventListener("hashchange", onHash);
	return () => {
		window.removeEventListener("pointerdown", onPress, true);
		window.removeEventListener("focusin", onFocus, true);
		for (const type of keys) window.removeEventListener(type, onKey, true);
		window.removeEventListener("hashchange", onHash);
	};
}
