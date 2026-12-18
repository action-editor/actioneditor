import { createFileRoute } from "@tanstack/react-router";
import { setupKeySections, setupKeyStates } from "@/lib/setup/keys";
import { checkSetupAccess } from "@/lib/admin/session";

/**
 * The `/setup` page's key checks (lib/setup/keys.ts).
 *
 *   GET                         every key, what it is for and where to get it (the same list the
 *                               app's source shows; nothing about this install)
 *   GET + x-setup-token (or a signed-in admin's cookie, /admin)  the same, plus `states`: for each name whether it is set, has a
 *                               built-in default, or is missing. Names only, never a value.
 *
 * A wrong token is refused and counted like on the other setup routes (lib/setup/setup-token.ts).
 */

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

export const Route = createFileRoute("/api/setup/keys")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const sections = setupKeySections();
				// Without a token or an admin sign-in: the list alone (nothing about this install).
				const refused = await checkSetupAccess(request);
				if (refused) return request.headers.get("x-setup-token") ? json(refused.body, refused.status) : json({ sections });
				return json({ sections, states: setupKeyStates(process.env, sections) });
			},
		},
	},
});
