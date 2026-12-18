import { createFileRoute } from "@tanstack/react-router";
import GuestError from "@/app/(workspace)/guest/[[...templateId]]/error";
import { GuestPage, getGuestPage, guestHead } from "@/src/screens/guest";

/**
 * /guest and /guest/<local template id>: the guest editor (src/screens/guest.tsx).
 * /guest is the editor inside the landing page while the homepage runs it, and
 * the editor alone when the homepage is an ordinary page without it.
 */
export const Route = createFileRoute("/guest/{-$templateId}")({
	validateSearch: (search: Record<string, unknown>) => ({
		site: typeof search.site === "string" ? search.site : undefined,
	}),
	loaderDeps: ({ search }) => ({ site: search.site }),
	loader: ({ params, deps }) => getGuestPage({ data: { templateId: params.templateId, site: deps.site } }),
	head: ({ loaderData }) => guestHead(loaderData),
	component: GuestRoute,
	// The guest editor's own error page, with its Sign up free and Log in links.
	errorComponent: ({ error, reset }) => <GuestError error={error} retry={reset} />,
});

function GuestRoute() {
	const { templateId } = Route.useParams();
	const { landing, browserPlugins, supportChat, helpFacts, chatWidgetId, homepage, identity } = Route.useLoaderData();
	return (
		<GuestPage
			templateId={templateId ?? null}
			landing={landing}
			browserPlugins={browserPlugins}
			supportChat={supportChat}
			helpFacts={helpFacts}
			chatWidgetId={chatWidgetId}
			homepage={homepage}
			identity={identity}
		/>
	);
}
