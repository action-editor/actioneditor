import { BrowserAiBoot, WpEditorPage } from "@/src/browser-only";
import { createFileRoute } from "@tanstack/react-router";
import { requireHostSurface } from "@/src/screens/host-surface";

/**
 * The WordPress host surface (plan: Action Editor for WordPress). The Action
 * Editor plugin opens this page in its own window from wp-admin, or in a
 * frame on a public page, with a session token for the site in the address
 * fragment. The editor here is the in-browser one a guest gets: nothing is
 * sent to Action Editor's servers. The site's Media Library is where a file
 * comes from and where an export goes, straight from this browser.
 *
 * Local only until the connection work (stage 1 of the plan) is in place.
 */
export const Route = createFileRoute("/host/editor/{-$templateId}")({
	loader: () => requireHostSurface(),
	head: () => ({
		meta: [{ title: "Action Editor for WordPress" }, { name: "robots", content: "noindex" }],
	}),
	component: WpEditorRoute,
});

function WpEditorRoute() {
	const { templateId } = Route.useParams();
	return (
		<div className="max-w-[100vw] overflow-x-hidden h-[100dvh] flex flex-col bg-gray-1">
			<BrowserAiBoot guest />
			<WpEditorPage templateId={templateId ?? null} />
		</div>
	);
}
