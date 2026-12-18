/**
 * Sign-ins to the person's own storage (Google Drive, Dropbox) run in a new
 * browser tab, so the page they started from (the editor, with work not yet
 * saved) is never navigated away. The new tab comes back to /app/settings with
 * `connect_tab=1` (a page that only does this: components/storage-connect-done.tsx), tells this site's other tabs the result over a
 * BroadcastChannel and closes itself, which leaves the person back where they
 * started; the tab they started from shows the result and reloads its list.
 * A browser that will not let the tab close shows the result there, with a
 * line saying it can be closed. Browser-only helpers.
 */

/** Where a sign-in started in a new tab comes back to. */
export const CONNECT_TAB_RETURN = "/app/settings?connect_tab=1";

/** The query key that marks a page as the sign-in's own tab. */
export const CONNECT_TAB_PARAM = "connect_tab";

const CHANNEL = "ae-storage-connections";

/** What the sign-in tab reports. */
export type ConnectResult = { provider: string; result: "connected" | "error"; message: string | null };

/** Pure: a provider's sign-in start address, coming back to the sign-in tab. */
export function connectTabHref(startPath: string): string {
	return `${startPath}?return_to=${encodeURIComponent(CONNECT_TAB_RETURN)}`;
}

/**
 * Open a sign-in in a new tab from a click. Opened by script, so the tab may
 * close itself when the sign-in is done. False when the browser blocked it:
 * the link's own target="_blank" then opens the tab instead.
 */
export function openConnectTab(href: string): boolean {
	if (typeof window === "undefined") return false;
	const w = window.open(href, "_blank");
	if (!w) return false;
	try {
		w.opener = null;
	} catch {
		// The new tab only talks back over the BroadcastChannel.
	}
	return true;
}

/** Tell this site's other tabs that the person's storage connections changed, and how a sign-in went. */
export function announceStorageChanged(result?: ConnectResult): void {
	if (typeof BroadcastChannel === "undefined") return;
	try {
		const ch = new BroadcastChannel(CHANNEL);
		ch.postMessage({ type: "changed", ...(result ? { connect: result } : {}) });
		ch.close();
	} catch {
		// Other tabs still reload when they are shown again.
	}
}

/**
 * Call `reload` when another tab changes the person's storage connections, and
 * when this tab is shown again; `onResult` gets a sign-in's result. Returns the
 * unsubscribe.
 */
export function onStorageChanged(reload: () => void, onResult?: (r: ConnectResult) => void): () => void {
	if (typeof window === "undefined") return () => {};
	let ch: BroadcastChannel | null = null;
	if (typeof BroadcastChannel !== "undefined") {
		try {
			ch = new BroadcastChannel(CHANNEL);
			ch.onmessage = (e) => {
				const data = e.data as { type?: string; connect?: ConnectResult } | null;
				if (data?.type !== "changed") return;
				reload();
				if (data.connect && onResult) onResult(data.connect);
			};
		} catch {
			ch = null;
		}
	}
	const onVisible = () => {
		if (document.visibilityState === "visible") reload();
	};
	document.addEventListener("visibilitychange", onVisible);
	return () => {
		ch?.close();
		document.removeEventListener("visibilitychange", onVisible);
	};
}

/** In the sign-in's own tab: close it shortly, once the result has been sent. */
export function closeConnectTabSoon(delayMs = 1200): void {
	if (typeof window === "undefined") return;
	window.setTimeout(() => window.close(), delayMs);
}
