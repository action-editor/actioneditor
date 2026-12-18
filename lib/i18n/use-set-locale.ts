"use client";

import { useRouter } from "@/src/web/navigation";
import { useCallback, useTransition } from "react";
import { LOCALE_COOKIE, type Locale } from "./locales";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/**
 * Switch the app's language: remember it in a cookie, then re-render the
 * server parts in place (router.refresh keeps the editor's state; a reload
 * would not). Inside a cross-site frame such as HighLevel, a Lax cookie is
 * never sent back, so there it is SameSite=None and partitioned.
 */
export function useSetLocale(): { setLocale: (locale: Locale) => void; pending: boolean } {
	const router = useRouter();
	const [pending, startTransition] = useTransition();
	const setLocale = useCallback(
		(locale: Locale) => {
			let framed = false;
			try {
				framed = window.top !== window.self;
			} catch {
				framed = true;
			}
			const attrs = framed ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax";
			// biome-ignore lint/suspicious/noDocumentCookie: a plain preference cookie, read by the server on the next request.
			document.cookie = `${LOCALE_COOKIE}=${locale}; Path=/; Max-Age=${ONE_YEAR_SECONDS}; ${attrs}`;
			startTransition(() => router.refresh());
		},
		[router],
	);
	return { setLocale, pending };
}
