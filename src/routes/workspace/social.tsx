import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * /app/social was removed: posts are made in a pipeline's Publish → New post,
 * and what was sent is in the Upcoming bar's History tab.
 */
export const Route = createFileRoute("/workspace/social")({
	beforeLoad: () => {
		throw redirect({ href: "/app/media" });
	},
});
