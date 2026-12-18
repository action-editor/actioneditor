/**
 * Whether this page may use a person's own AI key at all, kept on the account or on the device.
 *
 * A person's own tab may. A worker box's page never does: it is signed in as whoever's job it
 * runs, and it must not ask for a password or open a vault. The AI window never does: it serves
 * other tabs. Nothing on the server.
 *
 * Browser-safe and pure.
 */

import { AI_WINDOW_PATH } from "../../browser-ai/ai-window-protocol";

type PageWindow = { __isSaladWorker?: boolean; __editorRealmRole?: string; location?: { pathname?: string } };

function pageWindow(): PageWindow | null {
	return typeof window === "undefined" ? null : (window as unknown as PageWindow);
}

/** A page that may use a key: a person's tab, never a box page or the AI window. */
export function ownKeyAllowedHere(): boolean {
	const w = pageWindow();
	if (!w) return false;
	if (w.__isSaladWorker === true) return false;
	if (w.location?.pathname === AI_WINDOW_PATH) return false;
	return true;
}

/** A page a person is looking at: one that may use a key and is not a hidden editor session. */
export function personCanAnswerHere(): boolean {
	return ownKeyAllowedHere() && pageWindow()?.__editorRealmRole !== "session";
}
