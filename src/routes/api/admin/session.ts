import { createFileRoute } from "@tanstack/react-router";
import {
	adminCookieFrom,
	adminCookieHeader,
	adminCookieValid,
	adminEmailsConfigured,
	mintAdminCookie,
	ownerIdFromSession,
} from "@/lib/admin/session";
import { readPersonSession } from "@/lib/auth/person-session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { checkSetupToken } from "@/lib/setup/setup-token";

/**
 * The /admin sign-in (lib/admin/session.ts).
 *
 *   GET     { signedIn, needsOwner }: whether this browser's admin cookie counts, and whether the
 *           install lists its admins (ADMIN_EMAILS) while no account on that list is signed in.
 *           Like the other setup routes it does not say whether a SETUP_TOKEN is set.
 *   POST    with `x-setup-token`: checks it (wrong ones counted, lib/setup/setup-token.ts) and,
 *           once ADMIN_EMAILS is set, that an account on it is signed in; then sets the cookie.
 *   DELETE  signs this browser out of admin.
 */

function json(body: unknown, status = 200, setCookie?: string): Response {
	const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
	if (setCookie) headers["set-cookie"] = setCookie;
	return new Response(JSON.stringify(body), { status, headers });
}

function cookie(request: Request, name: string): string | undefined {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k !== name) continue;
		try {
			return decodeURIComponent(v.join("="));
		} catch {
			return v.join("=");
		}
	}
	return undefined;
}

/** Secure unless the site is served over plain http (local development). */
const secureFor = (request: Request) => new URL(request.url).protocol === "https:";

async function state(request: Request) {
	const owner = await ownerIdFromSession(readPersonSession(cookie(request, SESSION_COOKIE)) ?? null);
	const emailsSet = adminEmailsConfigured();
	return {
		signedIn: adminCookieValid(adminCookieFrom(request.headers.get("cookie")), owner),
		needsOwner: emailsSet && !owner,
		emailsSet,
		ownerId: owner,
	};
}

export const Route = createFileRoute("/api/admin/session")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const s = await state(request);
				return json({ signedIn: s.signedIn, needsOwner: s.needsOwner });
			},
			POST: async ({ request }) => {
				const refused = checkSetupToken(request);
				if (refused) return json(refused.body, refused.status);
				const s = await state(request);
				if (s.emailsSet && !s.ownerId) {
					return json(
						{
							error: "Sign in to the app with an account listed in ADMIN_EMAILS first, then enter the setup token here.",
							code: "needs_owner",
						},
						403,
					);
				}
				return json({ ok: true }, 200, adminCookieHeader(mintAdminCookie(s.emailsSet ? s.ownerId : null), secureFor(request)));
			},
			DELETE: async ({ request }) => json({ ok: true }, 200, adminCookieHeader("", secureFor(request))),
		},
	},
});
