import { createFileRoute, redirect } from "@tanstack/react-router";

/** /ext/social was removed (see /workspace/social): HighLevel's tab opens the editor, same location and company. */
export const Route = createFileRoute("/ext/social")({
	beforeLoad: ({ location }) => {
		throw redirect({ href: `/ext/media${location.searchStr ?? ""}` });
	},
});
