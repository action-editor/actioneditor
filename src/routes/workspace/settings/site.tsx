import { createFileRoute, redirect } from "@tanstack/react-router";

/** /app/settings/site: this page now lives in the admin section, under its sign-in (src/routes/admin.tsx). */
export const Route = createFileRoute("/workspace/settings/site")({
	beforeLoad: () => {
		throw redirect({ to: "/admin", search: { tab: "site" } });
	},
});
