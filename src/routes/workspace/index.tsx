import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * /workspace has no page of its own: the app opens on the editor. The query
 * goes along, so a link such as a community reply email's /app?thread=…
 * reaches the editor with it.
 */
export const Route = createFileRoute("/workspace/")({
	beforeLoad: ({ location }) => {
		throw redirect({ href: `/app/media${location.searchStr ?? ""}` });
	},
});
