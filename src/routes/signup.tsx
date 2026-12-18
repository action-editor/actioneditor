import { createFileRoute, redirect } from "@tanstack/react-router";

/** /signup: sign-in makes the account. */
export const Route = createFileRoute("/signup")({
	beforeLoad: () => {
		const params = new URLSearchParams({ next: "/app" });
		throw redirect({ href: `/login?${params.toString()}` });
	},
});
