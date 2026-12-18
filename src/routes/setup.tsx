import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * /setup, the address the self-host guide and older installs give: the setup
 * steps now live in the admin section (src/routes/admin.tsx), behind its
 * sign-in. A new install still starts here and is sent on.
 */
export const Route = createFileRoute("/setup")({
	beforeLoad: () => {
		throw redirect({ to: "/admin" });
	},
});
