/**
 * The session id an upload link page sends with every reserve call.
 *
 * The server binds a link to the first session id that starts an upload
 * (reserve_upload_link_bytes) and refuses every other id, which is what stops a
 * forwarded link from being used by several people. The id used to be minted on
 * each page load, so a reload, a reopened tab or a second tab in the SAME
 * browser was refused as "another browser" once one upload had started. Keeping
 * the id per link in the browser's own storage lets that browser come back;
 * another browser, or a private window, still has no id and is still refused.
 *
 * Storage can be missing or throw (private mode, blocked site data): the page
 * then falls back to an id that lasts for the page load, as before.
 */

export interface SessionStorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

const KEY_PREFIX = "upload-link-session:";

/** FNV-1a over the token, so the signed token itself is never written to storage. */
export function uploadLinkStorageKey(token: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < token.length; i++) {
		hash ^= token.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${KEY_PREFIX}${hash.toString(16).padStart(8, "0")}-${token.length}`;
}

export function mintSessionId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `s-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * The id for this link in this browser: the stored one when there is one,
 * otherwise a new one, stored when storage allows.
 */
export function uploadLinkSessionId(
	token: string,
	storage: SessionStorageLike | null | undefined,
	mint: () => string = mintSessionId,
): string {
	if (!token || !storage) return mint();
	const key = uploadLinkStorageKey(token);
	try {
		const saved = storage.getItem(key);
		if (saved && saved.length <= 200) return saved;
	} catch {
		return mint();
	}
	const fresh = mint();
	try {
		storage.setItem(key, fresh);
	} catch {
		// Not stored: this id lasts for the page load only.
	}
	return fresh;
}

export const UPLOAD_LINK_COMPLETE_URL = "/api/upload-link/complete";

/**
 * Give back the reservation of a file whose upload the closing page cut off.
 * Reserve charges the whole file before its bytes move, and only the page's own
 * failure path refunded it, so a tab closed mid-upload left the reopened link a
 * file and those bytes short: a one-file link then refused the retry. The page
 * is going away, so this goes by sendBeacon (a keepalive fetch where there is
 * none), as text, which a beacon sends without a preflight.
 */
export function sendReleaseBeacon(
	nav: { sendBeacon?: (url: string, data?: string) => boolean } | null | undefined,
	release: { token: string; sessionId: string; bytes: number },
): boolean {
	const body = JSON.stringify({ ...release, ok: false, newFile: true });
	try {
		if (nav?.sendBeacon?.(UPLOAD_LINK_COMPLETE_URL, body)) return true;
	} catch {
		// Fall through to fetch.
	}
	try {
		void fetch(UPLOAD_LINK_COMPLETE_URL, { method: "POST", body, keepalive: true }).catch(() => {});
		return true;
	} catch {
		return false;
	}
}
