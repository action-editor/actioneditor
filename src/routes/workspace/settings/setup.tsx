import { createFileRoute, redirect } from "@tanstack/react-router";

/** /app/settings/setup: this page now lives in the admin section, under its sign-in (src/routes/admin.tsx). */
export const Route = createFileRoute("/workspace/settings/setup")({
	beforeLoad: () => {
		throw redirect({ to: "/admin", search: { tab: "payments" } });
	},
});
