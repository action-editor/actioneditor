/**
 * What the desktop app's bundled copy answers to a request. That copy is one
 * page, the guest editor, served on a loopback address by a server that has
 * no accounts, database or secrets behind it.
 *
 * Pure, so the rules are tested without a server (test/desktop-mode.test.ts).
 */

export type DesktopRequestVerdict =
	/** Not addressed to this app: another site's page reaching for 127.0.0.1 (DNS rebinding). */
	| "forbidden"
	/** An API route. The editor's own guard answers these in the page; none is served. */
	| "not-found"
	/** The root: the editor is the only page. */
	| "guest"
	| "pass";

/** The port the bundled server listens on unless `PORT` says otherwise (desktop/src/main.ts). */
export const DESKTOP_DEFAULT_PORT = "47615";

export function desktopRequestVerdict(input: {
	host: string | null | undefined;
	pathname: string;
	port?: string | null;
}): DesktopRequestVerdict {
	const port = (input.port ?? "").trim() || DESKTOP_DEFAULT_PORT;
	const host = (input.host ?? "").trim().toLowerCase();
	if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return "forbidden";
	if (input.pathname === "/api" || input.pathname.startsWith("/api/")) return "not-found";
	if (input.pathname === "/") return "guest";
	return "pass";
}
