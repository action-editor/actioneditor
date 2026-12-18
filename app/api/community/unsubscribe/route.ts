import type { AppRequest } from "@/src/web/http";
import { unsubscribeUser } from "@/lib/community/email";
import { setReplyEmailsOff } from "@/lib/community/store";

function page(title: string, body: string, token: string | null, again: "on" | "off" | null): Response {
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const form =
		token && again
			? `<form method="post"><input type="hidden" name="t" value="${esc(token)}"><input type="hidden" name="emails" value="${again}"><button type="submit">${
					again === "on" ? "Turn reply emails back on" : "Turn reply emails off"
				}</button></form>`
			: "";
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(
		title,
	)}</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}button{font:inherit;padding:.5rem 1rem;cursor:pointer}</style></head><body><h1>${esc(
		title,
	)}</h1><p>${esc(body)}</p>${form}</body></html>`;
	return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/**
 * GET /api/community/unsubscribe?t=<signed> — the link in a reply email: turns
 * these emails off at once (one click) and offers to turn them back on.
 */
export async function GET(request: AppRequest) {
	const token = new URL(request.url).searchParams.get("t");
	const userId = unsubscribeUser(token);
	if (!userId) return page("This link has expired", "Sign in and open the community to manage your emails.", null, null);
	try {
		await setReplyEmailsOff(userId, true);
	} catch {
		return page("Not saved", "Something went wrong. Try the link again in a minute.", null, null);
	}
	return page("Reply emails are off", "You will not get emails about replies to your threads.", token, "on");
}

/** POST (form or one-click) t=<signed>&emails=on|off — turns the emails off, or back on. */
export async function POST(request: AppRequest) {
	const url = new URL(request.url);
	const form = await request.formData().catch(() => null);
	const token = (form?.get("t") as string | null) ?? url.searchParams.get("t");
	const userId = unsubscribeUser(token);
	if (!userId) return page("This link has expired", "Sign in and open the community to manage your emails.", null, null);
	const on = form?.get("emails") === "on";
	await setReplyEmailsOff(userId, !on);
	return on
		? page("Reply emails are on", "You will get an email when someone replies to your threads.", token, "off")
		: page("Reply emails are off", "You will not get emails about replies to your threads.", token, "on");
}
