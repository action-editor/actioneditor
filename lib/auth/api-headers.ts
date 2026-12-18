/**
 * lib/auth/api-headers.ts — extra headers for same-origin API calls, for a page
 * that authenticates with a token instead of a session cookie.
 *
 * The standalone recorder is the only such page. Normally /recorder/authorize
 * sets it a real `ae_session` cookie, but an iOS webview's pop-out lands it in Safari
 * where that cookie can be dropped, leaving the signed recorder token in its URL
 * as the sole credential. The recorder reuses the editor's browse and upload
 * helpers wholesale — `loadLibrarySources`, `listSourceItems`,
 * `createFolderInSource`, `uploadToSource` — and every one of them fetches a
 * first-party route.
 *
 * So the token is registered once here at page mount and those helpers read it,
 * rather than being threaded as a parameter through fifteen functions that no
 * other caller has any use for. Ambient state is the trade: it is set in exactly
 * one place, and a page that never sets it (every other page in the app) sends
 * nothing extra and authenticates by cookie as before.
 */

/**
 * Header the standalone recorder authenticates with.
 *
 * Declared here rather than beside the server-side verifier because that module
 * reads the request's headers on the server (src/web/request.ts) and so cannot
 * be pulled into a client page.
 */
export const RECORDER_TOKEN_HEADER = "x-recorder-token";

let headers: Record<string, string> = {};

/** Register headers to attach to first-party API calls from this page. */
export function setApiAuthHeaders(next: Record<string, string>): void {
	headers = next;
}

/** Spread into a fetch's headers. Empty unless a page registered something. */
export function apiAuthHeaders(): Record<string, string> {
	return headers;
}
