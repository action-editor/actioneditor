/**
 * The editor published as a Claude artifact (scripts/artifact/build.mjs,
 * vite.artifact.config.mts): the guest editor and nothing else, with no
 * server of ours behind it.
 *
 * The web app draws this page on the server first (src/routes/__root.tsx and
 * src/screens/guest.tsx). An artifact is a folder of files, so here the same
 * components are mounted by the browser alone:
 *
 * - What the root route reads from the request (the language and its
 *   messages) is read from this browser: the language picker's cookie, then
 *   the browser's languages.
 * - The router keeps its address in memory. The artifact's own address is a
 *   folder that changes with each version (/_f/<version>/), which no route
 *   matches, and the page may not change it. The editor starts at /guest (the
 *   last project saved in this browser, as the web app's /guest does) and its
 *   links to /guest/<local template id> work inside the page.
 * - Every call the editor makes to our API is answered by the guest fetch
 *   guard (components/action-editor-backdrop/guest-fetch-guard.ts) before it
 *   leaves the page, "use server" functions included: their browser half
 *   posts to /api/server-action (src/web/server-actions.client.ts). The
 *   guard goes on when the guest page mounts, after the upgrade listener, as
 *   in the web app (the order decides who shows the sign-up prompt). The one
 *   call made before that, the theme's account lookup, finds no file and
 *   keeps this browser's own theme.
 *
 * Nothing here uses TanStack Start: no server function, no hydration.
 */
import "@/app/globals.css";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
	redirect,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "@/app/app-theme";
import GuestError from "@/app/(workspace)/guest/[[...templateId]]/error";
import { ThemeSyncProvider } from "@/app/ThemeSyncProvider";
import { CheckoutHost } from "@/components/checkout-host";
import { GuestEditorPage } from "@/components/guest-editor/guest-editor-page";
import { UpgradeRequiredListener } from "@/components/upgrade-required-listener";
import { ARTIFACT_START_ADDRESS_KEY, GUEST_EDITOR_PATH } from "@/lib/editor/session";
import { LOCALE_COOKIE, type Locale, resolveLocale } from "@/lib/i18n/locales";
import en from "@/lib/i18n/messages/en";
import { BrowserAiBoot } from "@/src/browser-only";

/** A language's messages: text, in groups by name. */
type Messages = { [key: string]: string | Messages };

/** Each language's messages, loaded only when this browser asks for it (as lib/i18n/request.ts does per request). */
const LOADERS: Record<Exclude<Locale, "en">, () => Promise<{ default: unknown }>> = {
	es: () => import("@/lib/i18n/messages/es"),
	fr: () => import("@/lib/i18n/messages/fr"),
	it: () => import("@/lib/i18n/messages/it"),
	pt: () => import("@/lib/i18n/messages/pt"),
	hi: () => import("@/lib/i18n/messages/hi"),
	ja: () => import("@/lib/i18n/messages/ja"),
	zh: () => import("@/lib/i18n/messages/zh"),
};

/** English underneath, so a key a language has not translated yet shows in English. */
function withEnglishFallback(base: Messages, overlay: Messages): Messages {
	const out: Messages = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		const under = base[key];
		out[key] =
			typeof value === "object" && typeof under === "object" ? withEnglishFallback(under, value) : value;
	}
	return out;
}

function cookie(name: string): string | undefined {
	try {
		return document.cookie
			.split(/;\s*/)
			.find((part) => part.startsWith(`${name}=`))
			?.slice(name.length + 1);
	} catch {
		// A frame that may not read cookies.
		return undefined;
	}
}

async function readIntl(): Promise<{ locale: Locale; messages: Messages; timeZone: string }> {
	const locale = resolveLocale(cookie(LOCALE_COOKIE), (navigator.languages ?? [navigator.language]).join(","));
	let messages = en as Messages;
	if (locale !== "en") {
		try {
			messages = withEnglishFallback(messages, (await LOADERS[locale]()).default as Messages);
		} catch (err) {
			console.error("[artifact] messages failed to load, showing English", err);
		}
	}
	document.documentElement.lang = locale;
	return { locale, messages, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

/** The same frame the root route draws every page in (src/routes/__root.tsx), without the document around it. */
const rootRoute = createRootRoute({
	// Read again when the language picker asks the router to refresh (lib/i18n/use-set-locale.ts).
	loader: () => readIntl(),
	component: function Root() {
		const { locale, messages, timeZone } = rootRoute.useLoaderData();
		return (
			<IntlProvider locale={locale} messages={messages} timeZone={timeZone}>
				<AppTheme>
					<ThemeSyncProvider />
					<UpgradeRequiredListener />
					<CheckoutHost />
					<Outlet />
				</AppTheme>
			</IntlProvider>
		);
	},
});

/** /guest and /guest/<local template id>, as the desktop app's copy shows it: the editor is the whole window (src/screens/guest.tsx). */
const guestRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: `${GUEST_EDITOR_PATH}/{-$templateId}`,
	component: function Guest() {
		const { templateId } = guestRoute.useParams();
		return (
			<div className="max-w-[100vw] overflow-x-hidden h-[100dvh] flex flex-col bg-gray-1">
				<BrowserAiBoot guest />
				<GuestEditorPage templateId={templateId ?? null} />
			</div>
		);
	},
	errorComponent: ({ error, reset }) => <GuestError error={error} retry={reset} />,
});

/** Any other address a link in the editor names (/, /app, /login) has no page here: back to the editor. */
const elsewhereRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "$",
	beforeLoad: () => {
		throw redirect({ href: GUEST_EDITOR_PATH });
	},
});

/** Where the editor opens: a template the page was reloaded to open (lib/editor/session.ts openEditorAddress), else /guest. */
function startAddress(): string {
	try {
		const kept = sessionStorage.getItem(ARTIFACT_START_ADDRESS_KEY);
		sessionStorage.removeItem(ARTIFACT_START_ADDRESS_KEY);
		if (kept && (kept === GUEST_EDITOR_PATH || kept.startsWith(`${GUEST_EDITOR_PATH}/`))) return kept;
	} catch {
		/* no session storage: start at /guest */
	}
	return GUEST_EDITOR_PATH;
}

const router = createRouter({
	routeTree: rootRoute.addChildren([guestRoute, elsewhereRoute]),
	history: createMemoryHistory({ initialEntries: [startAddress()] }),
	defaultPreload: false,
});

const mount = document.getElementById("root");
if (!mount) throw new Error("the artifact page has no #root");
createRoot(mount).render(<RouterProvider router={router} />);
