/**
 * Navigation for pages and server code, on TanStack Router: `redirect` and
 * `notFound`, and the hooks that read the address and move between pages.
 * The names and signatures are those of Next.js's `next/navigation`, which
 * the pages were written against.
 */
import {
	isNotFound,
	isRedirect,
	notFound as routerNotFound,
	redirect as routerRedirect,
	useLocation,
	useRouter as useTanStackRouter,
} from "@tanstack/react-router";
import { useMemo } from "react";

/** Works by throwing. Any address: a path here or a full URL. */
export function redirect(url: string): never {
	throw routerRedirect({ href: url, statusCode: 307 });
}

export function permanentRedirect(url: string): never {
	throw routerRedirect({ href: url, statusCode: 308 });
}

export function notFound(): never {
	throw routerNotFound();
}

/** In a catch: lets a redirect or a not-found carry on up. */
export function unstable_rethrow(err: unknown): void {
	if (isRedirect(err) || isNotFound(err)) throw err;
}

export function useRouter() {
	const router = useTanStackRouter();
	return useMemo(
		() => ({
			push: (href: string) => void router.navigate({ href }),
			replace: (href: string) => void router.navigate({ href, replace: true }),
			refresh: () => void router.invalidate(),
			back: () => router.history.back(),
			forward: () => router.history.forward(),
			prefetch: (_href: string) => {},
		}),
		[router],
	);
}

/** The address the browser shows (/app/…), not the route behind it (/workspace/…). */
export function usePathname(): string {
	const location = useLocation();
	return new URL(location.publicHref, "http://localhost").pathname;
}

export function useSearchParams(): URLSearchParams {
	const searchStr = useLocation({ select: (l) => l.searchStr });
	return useMemo(() => new URLSearchParams(searchStr), [searchStr]);
}
