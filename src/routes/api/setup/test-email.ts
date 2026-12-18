import { createFileRoute } from "@tanstack/react-router";
import { checkSetupAccess } from "@/lib/admin/session";
import { sendTestEmail } from "@/lib/email/test-email";
import { appOrigin } from "@/lib/site/app-origin";

/**
 * /admin → Keys "Send a test email" (lib/email/test-email.ts).
 *
 *   POST { to }   one test email to `to` from AUTH_EMAIL_FROM through the app's email
 *                 transport; answers { ok, code, from?, transport?, reason? }.
 *
 * The setup token or a signed-in admin (lib/admin/session.ts checkSetupAccess).
 */

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

export const Route = createFileRoute("/api/setup/test-email")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				const refused = await checkSetupAccess(request);
				if (refused) return json(refused.body, refused.status);
				const body = (await request.json().catch(() => ({}))) as { to?: unknown };
				const site = appOrigin({ request }) ?? new URL(request.url).origin;
				return json(await sendTestEmail(body.to, site));
			},
		},
	},
});
