"use client";

/**
 * Counts one view of a member's page (POST /api/pages/view): once an hour per
 * browser and page, remembered in the browser itself, since the server's own
 * once-an-hour memory is per isolate on AI Studio and catches little there.
 * Only in a browser: crawlers that run no script are not counted.
 */

import { useEffect } from "react";

const SEEN_MS = 60 * 60 * 1000;

/** Whether this browser counted a view of the page within the hour; notes this one when not. Pure but for `store`. */
export function seenWithinHour(store: Pick<Storage, "getItem" | "setItem"> | null, handle: string, now = Date.now()): boolean {
	if (!store) return false;
	const key = `ae-page-view:${handle}`;
	try {
		const at = Number(store.getItem(key));
		if (Number.isFinite(at) && at > now - SEEN_MS && at <= now) return true;
		store.setItem(key, String(now));
	} catch {
		// Storage full or blocked: count it.
	}
	return false;
}

export function PageViewBeacon({ handle }: { handle: string }) {
	useEffect(() => {
		let store: Storage | null = null;
		try {
			store = window.localStorage;
		} catch {
			store = null;
		}
		if (seenWithinHour(store, handle)) return;
		const body = JSON.stringify({ handle });
		try {
			if (navigator.sendBeacon?.("/api/pages/view", new Blob([body], { type: "application/json" }))) return;
		} catch {
			// Fall through to fetch.
		}
		void fetch("/api/pages/view", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
	}, [handle]);
	return null;
}
