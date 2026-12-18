import { createFileRoute, redirect } from "@tanstack/react-router";

/** /app/integrations has no page of its own any more: it opens the editor. */
export const Route = createFileRoute("/workspace/integrations")({
	beforeLoad: () => {
		throw redirect({ href: "/app/media" });
	},
});
