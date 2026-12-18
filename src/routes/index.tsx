import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import GuestError from "@/app/(workspace)/guest/[[...templateId]]/error";
import { frontDoorPath, guestEditorEnabled, isActionEditorSurface } from "@/sites";
import { GuestPage, guestHead, loadGuestPage } from "@/src/screens/guest";
import { HomepageScreen, homepageHead, loadHomepagePage } from "@/src/screens/homepage";
import { LoginPage, type LoginSearch, loadLoginPage, loginSearch } from "@/src/screens/login";

/**
 * The root. actioneditor.com's front door is the guest editor, at this
 * address: the live editor with nobody signed in. With guest mode off it is
 * the sign-up card (src/screens/login.tsx), also without the address changing.
 * Every other public host is decided before this runs (proxy.ts: the older
 * domains forward to actioneditor.com), so what is
 * left is localhost and a *.vercel.app deployment, which go to the same front
 * door by its own address.
 *
 * A homepage whose owner hid or removed its Live editor block (/admin →
 * Pages) is an ordinary page, shown here on every host and with guest mode on
 * or off (src/screens/homepage.tsx); its buttons lead to /guest,
 * the editor alone, or to sign-up.
 */
const getFrontDoor = createServerFn({ method: "GET" })
	.validator((data: LoginSearch) => data)
	.handler(async ({ data }) => {
		const home = await loadHomepagePage();
		if (home) return { guest: null, login: null, home };
		const host = getRequestHeader("host") ?? "";
		if (isActionEditorSurface(host, data.site)) {
			if (guestEditorEnabled()) return { guest: await loadGuestPage({ site: data.site }), login: null, home: null };
			// With guest mode off the front door is the sign-up card.
			return { guest: null, login: await loadLoginPage(data), home: null };
		}
		throw redirect({ href: frontDoorPath() });
	});

export const Route = createFileRoute("/")({
	// `site` picks the front door on a host that is not actioneditor.com; the
	// others are the sign-up card's own parameters.
	validateSearch: loginSearch,
	loaderDeps: ({ search }) => search,
	loader: ({ deps }) => getFrontDoor({ data: deps }),
	head: ({ loaderData }) => (loaderData?.home ? homepageHead(loaderData.home) : guestHead(loaderData?.guest ?? undefined)),
	component: FrontDoor,
	// The guest editor's own error page, with its Sign up free and Log in links.
	errorComponent: ({ error, reset }) => <GuestError error={error} retry={reset} />,
});

function FrontDoor() {
	const { guest, login, home } = Route.useLoaderData();
	if (home) return <HomepageScreen data={home} />;
	if (login) return <LoginPage data={login} />;
	return (
		<GuestPage
			templateId={null}
			landing={guest?.landing ?? false}
			browserPlugins={guest?.browserPlugins ?? false}
			supportChat={guest?.supportChat ?? null}
			helpFacts={guest?.helpFacts ?? []}
			chatWidgetId={guest?.chatWidgetId ?? null}
			homepage={guest?.homepage ?? null}
			identity={guest?.identity ?? null}
		/>
	);
}
