/**
 * The app's page addresses. Experience ids came from Whop, where each company's
 * install had its own; with Whop gone (2026-11) no address, table, request or
 * page carries one.
 */

/*
 * Page addresses. Pages live under the route `/workspace/…`; the address
 * people see is `/app/…`, which proxy.ts rewrites onto that route (the bare
 * `/app` is the media home, `/workspace/media`).
 * Old addresses that carried a per-install id (`/experiences/<id>/…`) and
 * direct `/workspace/…` addresses redirect to their `/app/…` form.
 */

const OLD_EXPERIENCE_PATH = /^\/experiences\/[^/]+(\/.*)?$/;
const WORKSPACE_PATH = /^\/workspace(\/.*)?$/;

/** `/experiences/<id>/uploads` or `/workspace/uploads` → `/app/uploads`; the media home is `/app`. Null for any other path. */
export function appPathFromRoutePath(pathname: string): string | null {
	const m = OLD_EXPERIENCE_PATH.exec(pathname) ?? WORKSPACE_PATH.exec(pathname);
	if (!m) return null;
	const rest = (m[1] ?? "").replace(/\/+$/, "");
	return rest === "" || rest === "/media" ? "/app" : `/app${rest}`;
}

/** `/app` → `/workspace/media`, `/app/uploads` → `/workspace/uploads`. Null for any other path. */
export function routePathFromAppPath(pathname: string): string | null {
	if (pathname === "/app" || pathname === "/app/") return "/workspace/media";
	if (!pathname.startsWith("/app/")) return null;
	return `/workspace${pathname.slice("/app".length)}`;
}

/** Request header proxy.ts sets on a rewritten /app/… page: the address asked for, with its query. */
export const APP_PATH_HEADER = "x-ae-app-path";

/**
 * Where sign-in should send someone back to after a signed-out visit to an app
 * page: the page's public `/app/…` address with its query, `/app` when the
 * path is not an app page.
 */
export function signInReturnPath(pathname: string, search = ""): string {
	const appPath = appPathFromRoutePath(pathname) ?? (pathname === "/app" || pathname.startsWith("/app/") ? pathname : null);
	if (!appPath) return "/app";
	const query = search && search !== "?" ? (search.startsWith("?") ? search : `?${search}`) : "";
	return `${appPath}${query}`;
}

/** The route form of a page address, for code that matches on the route's shape. */
export function asRoutePath(pathname: string): string {
	return routePathFromAppPath(pathname) ?? pathname;
}

/** True for the app's own pages: `/app/…`, `/workspace/…`, an old `/experiences/<id>/…`. */
export function isAppPagePath(pathname: string): boolean {
	return (
		/^\/experiences\/[^/?#]+/.test(pathname) ||
		pathname === "/app" ||
		pathname.startsWith("/app/") ||
		pathname === "/workspace" ||
		pathname.startsWith("/workspace/")
	);
}
