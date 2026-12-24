import { createRootRoute, HeadContent, Outlet, Scripts, useRouter } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import type { ReactNode } from "react";
import { IntlProvider } from "use-intl";
import { AppTheme } from "@/app/app-theme";
import { STANDALONE_DARK } from "@/lib/theme/standalone-page";
import { LastError } from "@/src/last-error";
import appCss from "@/app/globals.css?url";
import { ThemeSyncProvider } from "@/app/ThemeSyncProvider";
import { ThemeScript } from "@/app/theme-script";
import { AssetRecovery } from "@/components/asset-recovery";
import { CheckoutHost } from "@/components/checkout-host";
import { PUBLIC_ENV_GLOBAL, publicEnvScript, publicEnvSnapshot } from "@/lib/env/public-env";
import { SkipLink } from "@/components/skip-link";
import { UpgradeRequiredListener } from "@/components/upgrade-required-listener";
import type { Locale } from "@/lib/i18n/locales";
import { siteMetadataForHost } from "@/lib/site/metadata";
import { appOrigin } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import { setPublicSite } from "@/lib/site/public-site";
import { siteDesignCss } from "@/lib/site/design-scale";
import { siteSettings } from "@/lib/site/settings";
import { SiteLookContext } from "@/components/pages/site-look";
import { getRequestIntl } from "@/src/web/intl-server";
import { NotFoundPage } from "@/src/screens/not-found";

/** A language's messages: text, in groups by name. */
type Messages = { [key: string]: string | Messages };

/**
 * What every page needs from the request: the reader's language with its
 * messages (lib/i18n), the title and description of the host it came in on,
 * and the site's design as CSS variables ("" for the built-in look; lib/site/design.ts, lib/site/design-scale.ts).
 */
/** `https://host` for the host a request named (plain http on this computer). */
function requestHostOrigin(host: string | undefined): string | null {
	const value = host?.trim().toLowerCase();
	if (!value || !/^[a-z0-9.:[\]-]+$/.test(value)) return null;
	return `${/^(localhost|127\.|\[::1\])/.test(value) ? "http" : "https"}://${value}`;
}

const getRootData = createServerFn({ method: "GET" }).handler(async () => {
	const { locale, messages } = await getRequestIntl();
	return {
		locale: locale as Locale,
		messages: messages as Messages,
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		site: siteMetadataForHost(getRequestHeader("host")),
		designCss: siteDesignCss(siteSettings().design),
		/** The design's logo and icons (/admin → Design); null: the built-in ones. */
		look: { logo: siteSettings().design?.logo ?? null, icons: siteSettings().design?.icons ?? null },
		/** The site's own address, name and support email, for code in the page (lib/site/public-site.ts). */
		publicSite: { origin: appOrigin() ?? requestHostOrigin(getRequestHeader("host")), name: siteName(), supportEmail: siteSettings().supportEmail },
	};
});

export const Route = createRootRoute({
	loader: () => getRootData(),
	// The language and host do not change between pages of one visit.
	staleTime: Number.POSITIVE_INFINITY,
	head: ({ loaderData }) => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ title: loaderData?.site.title },
			{ name: "description", content: loaderData?.site.description },
		],
		links: [
			{ rel: "stylesheet", href: appCss },
			...(loaderData?.look.icons
				? [
						// The site's own icons (/admin → Design), with the app manifest that lists them.
						{ rel: "icon", href: loaderData.look.icons.png32, type: "image/png", sizes: "32x32" },
						{ rel: "apple-touch-icon", href: loaderData.look.icons.png180, sizes: "180x180" },
						{ rel: "manifest", href: "/api/site/manifest" },
					]
				: [
						loaderData?.site.icon
							? { rel: "icon", href: loaderData.site.icon.url, type: loaderData.site.icon.type }
							: { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
					]),
		],
	}),
	component: RootComponent,
	notFoundComponent: NotFoundPage,
	errorComponent: RootError,
});

/**
 * This request's script nonce (src/router.tsx, lib/site/security-headers.ts),
 * for the scripts the root prints itself. In the browser the router has read
 * it back from the page, so hydration sees the same value.
 */
function useScriptNonce(): string | undefined {
	return useRouter().options.ssr?.nonce;
}

/**
 * The public settings the server runs with, for a build that reads them in
 * the browser at run time (lib/env/public-env.ts). The server writes them;
 * the browser writes back what it was given, so hydration sees the same text.
 */
function PublicEnvScript() {
	const nonce = useScriptNonce();
	const values =
		typeof window === "undefined"
			? publicEnvSnapshot(process.env)
			: ((globalThis as Record<string, unknown>)[PUBLIC_ENV_GLOBAL] as Record<string, string> | undefined) ?? {};
	return <script nonce={nonce} dangerouslySetInnerHTML={{ __html: publicEnvScript(values) }} />;
}

/**
 * The last boundary: the root's own data could not be read, or an error got
 * past every page's boundary. None of the app's providers or its stylesheet
 * can be counted on here, so this is a document of its own with a page whose
 * every style is inline (src/last-error.tsx) and the scripts that make its
 * buttons work.
 */
function RootError({ error, reset }: { error: unknown; reset: () => void }) {
	const nonce = useScriptNonce();
	return (
		<html lang="en" style={{ backgroundColor: STANDALONE_DARK.page, colorScheme: "dark" }}>
			<head>
				<meta charSet="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<title>Something went wrong</title>
				<AssetRecovery nonce={nonce} />
				<PublicEnvScript />
			</head>
			<body style={{ margin: 0 }}>
				<LastError error={error} retry={reset} />
				<Scripts />
			</body>
		</html>
	);
}

function RootComponent() {
	return (
		<RootDocument>
			<Outlet />
		</RootDocument>
	);
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
	const { locale, messages, timeZone, designCss: siteDesignCss, look, publicSite } = Route.useLoaderData();
	// Before anything below renders: pages ask lib/site/public-site.ts for the site's address.
	setPublicSite(publicSite);
	const nonce = useScriptNonce();
	return (
		<html lang={locale} suppressHydrationWarning>
			<head>
				<AssetRecovery nonce={nonce} />
				<PublicEnvScript />
				<ThemeScript nonce={nonce} />
				<HeadContent />
				{/* After the app stylesheet, so the site's own colours win. */}
				{siteDesignCss ? <style id="site-design" dangerouslySetInnerHTML={{ __html: siteDesignCss }} /> : null}
			</head>
			<body className="antialiased">
				{/* The app's text in the request's language (lib/i18n). */}
				<IntlProvider locale={locale} messages={messages} timeZone={timeZone}>
					{/* The first Tab stop on every page; it reads its text from the provider above. */}
					<SkipLink />
					<SiteLookContext.Provider value={{ logo: look.logo }}>
						<AppTheme>
							<ThemeSyncProvider />
							<UpgradeRequiredListener />
							<CheckoutHost />
							{children}
						</AppTheme>
					</SiteLookContext.Provider>
				</IntlProvider>
				<Scripts />
			</body>
		</html>
	);
}
