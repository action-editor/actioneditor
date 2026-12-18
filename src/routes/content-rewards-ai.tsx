import { createFileRoute, redirect } from "@tanstack/react-router";

/** /content-rewards-ai: the Content Rewards AI home page was removed with campaigns (2026-12-02); old links land on the front door. */
export const Route = createFileRoute("/content-rewards-ai")({
	beforeLoad: () => {
		throw redirect({ href: "/" });
	},
});
