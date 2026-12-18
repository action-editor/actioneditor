/**
 * The small HTML page shown inside the social-connect OAuth popup when it
 * cannot go on (GET /api/social-connections/oauth-proxy/:platform). Everything
 * written into it is escaped: the title, and the detail, which can carry a
 * path segment or HighLevel's own error text. Web addresses in the detail
 * become links.
 */

import { linkParts } from "@/lib/text/link-parts";
import { standaloneCss } from "@/lib/theme/standalone-page";

export function escapeHtml(value: unknown): string {
	return String(value ?? "").replace(
		/[&<>"'`]/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" })[c] as string,
	);
}

/** Escaped text, with its web addresses as links that open in a new tab. */
export function linkedHtml(text: string): string {
	return linkParts(text)
		.map((p) =>
			p.kind === "link"
				? `<a href="${escapeHtml(p.href)}" target="_blank" rel="sponsored noopener noreferrer">${escapeHtml(p.href)}</a>`
				: escapeHtml(p.text),
		)
		.join("");
}

export function oauthPopupErrorPage(title: string, detail: string): string {
	const t = escapeHtml(title);
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>${t}</title>
	<style>${standaloneCss("light", "centered")}</style>
</head>
<body>
	<div class="card center">
		<h1>${t}</h1>
		<p class="muted">${linkedHtml(detail)}</p>
		<button class="ghost" onclick="window.close()">Close</button>
	</div>
</body>
</html>`;
}

/** Response headers for that page: HTML, and nothing in it may run but the Close button. */
export const OAUTH_POPUP_ERROR_HEADERS: Record<string, string> = {
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
	"X-Content-Type-Options": "nosniff",
};
