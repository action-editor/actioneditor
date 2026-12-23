import type { AppRequest } from "@/src/web/http";
import { appOrigin, attachAfterConnect, connectLinkUrl, readConnectLinkToken, startConnect } from "@/lib/posting/connect-link";
import { getServiceSupabase } from "@/lib/supabase/service";
import { standaloneCss } from "@/lib/theme/standalone-page";

/**
 * GET /api/posting/connect-link/:token[?platform=]
 *
 * Sends someone holding a connect link (lib/posting/connect-link.ts) on to the
 * service's own page for connecting a social account: Upload-Post's connect
 * page, or HighLevel's sign-in for one platform on the owner's own location.
 * No sign-in here: the signed token is the permission, and it names one
 * connection of the owner's.
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	const { token } = await params;
	const target = readConnectLinkToken(token);
	if (!target) return page("Link not valid", "This connect link is not valid. Ask for a new one.", 404);
	const back = new URL(connectLinkUrl(token, request.nextUrl.origin || appOrigin()));
	back.searchParams.set("done", "1");
	const result = await startConnect(getServiceSupabase(), target, {
		platform: request.nextUrl.searchParams.get("platform") ?? undefined,
		returnUrl: back.href,
	});
	if ("redirect" in result) return Response.redirect(result.redirect, 302);
	if ("html" in result) return new Response(result.html, { status: 200, headers: { "Content-Type": result.contentType } });
	return page("Could not connect", result.error, result.status);
}

/**
 * POST /api/posting/connect-link/:token  { platform, accountId, selectedOriginId?, reconnectAccounts? }
 *
 * What the link's page sends when the service's sign-in window closes with an
 * account id (HighLevel): the channel or page behind it is added to the
 * owner's location. Answers `{ ok, name }`, `{ needsSelection, profiles }`
 * when there are several to pick from, or `{ error }`. The signed token is the
 * permission, as for GET.
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	const { token } = await params;
	const target = readConnectLinkToken(token);
	if (!target) return Response.json({ error: "This connect link is not valid. Ask for a new one." }, { status: 404 });
	let body: { platform?: unknown; accountId?: unknown; selectedOriginId?: unknown; reconnectAccounts?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (typeof body.platform !== "string" || typeof body.accountId !== "string" || !body.platform || !body.accountId) {
		return Response.json({ error: "platform and accountId are required" }, { status: 400 });
	}
	const result = await attachAfterConnect(target, {
		platform: body.platform,
		accountId: body.accountId,
		selectedOriginId: typeof body.selectedOriginId === "string" && body.selectedOriginId ? body.selectedOriginId : undefined,
		reconnectAccounts: Array.isArray(body.reconnectAccounts) ? body.reconnectAccounts.filter((a): a is string => typeof a === "string") : undefined,
	});
	// Nothing to add for this service: its sign-in already did.
	if (!result) return Response.json({ ok: true });
	if ("error" in result) return Response.json({ error: result.error }, { status: result.status });
	if ("needsSelection" in result) return Response.json({ ok: false, needsSelection: true, profiles: result.profiles });
	return Response.json({ ok: true, name: result.attached.name });
}

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function page(title: string, detail: string, status: number): Response {
	return new Response(
		`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtml(title)}</title><style>${standaloneCss("light", "centered")}</style></head><body><div class="card center"><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(detail)}</p><button class="ghost" onclick="window.close()">Close</button></div></body></html>`,
		{ status, headers: { "Content-Type": "text/html" } },
	);
}
