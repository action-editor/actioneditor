import type { AppRequest } from "@/src/web/http";
import { appOrigin, connectLinkUrl, readConnectLinkToken, startConnect } from "@/lib/posting/connect-link";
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

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function page(title: string, detail: string, status: number): Response {
	return new Response(
		`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtml(title)}</title><style>${standaloneCss("light", "centered")}</style></head><body><div class="card center"><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(detail)}</p><button class="ghost" onclick="window.close()">Close</button></div></body></html>`,
		{ status, headers: { "Content-Type": "text/html" } },
	);
}
