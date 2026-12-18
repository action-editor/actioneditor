import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { LOCALE_COOKIE, type Locale, resolveLocale } from "@/lib/i18n/locales";
import en from "@/lib/i18n/messages/en/toolServers.json";
import es from "@/lib/i18n/messages/es/toolServers.json";
import fr from "@/lib/i18n/messages/fr/toolServers.json";
import hi from "@/lib/i18n/messages/hi/toolServers.json";
import it from "@/lib/i18n/messages/it/toolServers.json";
import ja from "@/lib/i18n/messages/ja/toolServers.json";
import pt from "@/lib/i18n/messages/pt/toolServers.json";
import zh from "@/lib/i18n/messages/zh/toolServers.json";
import { getServiceSupabase } from "@/lib/supabase/service";
import { handleToolServerCallback } from "@/lib/tool-servers/http";

/**
 * Where a tool server's sign-in page sends the browser back (OAuth authorization code).
 * lib/tool-servers/service.ts finishes the sign-in: the row is found by the `state`, which only
 * the person who started it was given, so this works in a tab that has no session cookie (the
 * settings page inside HighLevel opens the sign-in in a new tab). A visitor signed in as
 * somebody else is refused.
 *
 * The answer is a small page of its own, in the person's language, that says what happened and
 * asks them to go back. It shows nothing the vendor sent.
 */

export const maxDuration = 60;

const MESSAGES: Record<Locale, { callback: Record<string, string> }> = { en, es, fr, hi, it, ja, pt, zh };

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function GET(request: Request) {
	const cookieStore = await cookies();
	const sessionUserId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	const locale = resolveLocale(cookieStore.get(LOCALE_COOKIE)?.value, request.headers.get("accept-language"));
	const text = MESSAGES[locale]?.callback ?? en.callback;
	const result = await handleToolServerCallback(getServiceSupabase(), sessionUserId, request);
	const title = result.ok ? text.doneTitle.replace("{name}", result.label) : text.failedTitle;
	const body = result.ok ? text.doneBody : text.failedBody;
	const html = `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(text.pageTitle)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#111;color:#f2f2f2}main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;line-height:1.5;color:#c8c8c8}@media (prefers-color-scheme: light){body{background:#fff;color:#111}p{color:#444}}</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></main></body>
</html>`;
	return new Response(html, {
		status: result.ok ? 200 : 400,
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" },
	});
}
