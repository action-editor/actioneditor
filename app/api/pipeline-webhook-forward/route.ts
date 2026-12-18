import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { PublicUrlRefused, requestPublicUrl } from "@/lib/rss/public-url";

/**
 * Pipeline Webhook Forward API
 *
 * POST /api/pipeline-webhook-forward
 * Body: { endpointUrl: string; payload: Record<string, unknown> }
 *
 * Server-side proxy for the Bulk Generate "Send to API endpoint" feature. Used
 * when the user's webhook (e.g. a make.com / Zapier catch hook) does not allow
 * cross-origin browser POSTs. Forwards the JSON payload to the endpoint.
 *
 * The address is one a user typed, so this must not become a way to reach
 * anything the server can reach and the user cannot: the host has to resolve
 * to public addresses only and the post goes to the address checked
 * (requestPublicUrl), a redirect is reported and not followed, and the
 * endpoint's reply is not handed back (the caller gets the status alone).
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: { endpointUrl?: unknown; payload?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl : "";
	if (!endpointUrl) {
		return Response.json({ error: "Invalid or disallowed endpoint URL" }, { status: 400 });
	}

	try {
		// Checked, then sent to the address checked; a redirect is answered, never followed.
		const res = await requestPublicUrl(endpointUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body.payload ?? {}),
			// Guard against a slow/hanging endpoint blocking the request.
			signal: AbortSignal.timeout(15000),
		});
		await res.body?.cancel().catch(() => {});
		if (res.status >= 300 && res.status < 400) {
			return Response.json({
				ok: false,
				status: res.status,
				error: "The endpoint answered with a redirect. Enter the address it redirects to.",
			});
		}
		return Response.json({ ok: res.ok, status: res.status });
	} catch (err) {
		if (err instanceof PublicUrlRefused) {
			return Response.json({ error: "Invalid or disallowed endpoint URL" }, { status: 400 });
		}
		return Response.json({ error: "Forward failed" }, { status: 502 });
	}
}
