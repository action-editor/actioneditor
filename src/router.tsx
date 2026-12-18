import { createRouter } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import AppError from "@/app/error";
import { appPathFromRoutePath, routePathFromAppPath } from "@/lib/experience/app";
import { NONCE_HEADER } from "@/lib/site/security-headers";
import { routeTree } from "./routeTree.gen";

/**
 * Addresses people see that are served by a route with another path. The same
 * mapping runs on the server and in the browser, so a page hydrates as the
 * route the server rendered. proxy.ts holds the rest of the per-host rules
 * (redirects, and rewrites onto server routes); src/server.ts joins the two.
 *
 *   /app/…   the app's pages, routes under /workspace/…
 *
 * (actioneditor.com/ is the guest editor without its address changing: the
 * root route renders it, src/routes/index.tsx.)
 */
function routeUrl(url: URL): URL | undefined {
	const routePath = routePathFromAppPath(url.pathname);
	if (routePath) {
		url.pathname = routePath;
		return url;
	}
	return undefined;
}

function publicUrl(url: URL): URL | undefined {
	const appPath = appPathFromRoutePath(url.pathname);
	if (appPath && !url.pathname.startsWith("/experiences/")) {
		url.pathname = appPath;
		return url;
	}
	return undefined;
}

/**
 * This request's script nonce (lib/site/security-headers.ts): proxy.ts puts
 * it on the request as `x-nonce` and in the page's content policy. On the
 * server the router prints it on every script, style and link it writes and
 * in `<meta property="csp-nonce">`; in the browser the router reads it back
 * from that meta tag when it hydrates, so nothing is needed here.
 */
const requestNonce = createIsomorphicFn()
	.server(() => getRequestHeader(NONCE_HEADER) || undefined)
	.client((): string | undefined => undefined);

export function getRouter() {
	return createRouter({
		routeTree,
		ssr: { nonce: requestNonce() },
		scrollRestoration: true,
		defaultPreload: false,
		// A render error in a page with no boundary of its own.
		defaultErrorComponent: ({ error, reset }) => <AppError error={error} retry={reset} />,
		rewrite: {
			input: ({ url }) => routeUrl(url),
			output: ({ url }) => publicUrl(url),
		},
	});
}

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
