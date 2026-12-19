import { createFileRoute, redirect } from "@tanstack/react-router";

/** /start: the Action Editor home page was removed with campaigns (2026-12-02); old links land on the front door. */
export const Route = createFileRoute("/start")({
	beforeLoad: () => {
		throw redirect({ href: "/" });
	},
});
