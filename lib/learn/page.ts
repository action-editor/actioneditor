/** The small page the linking popup ends on. Server only. */

import { standaloneCss } from "@/lib/theme/standalone-page";

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A page with a heading and a sentence; `close` shuts the popup after a moment (the page behind reloads when it does). */
export function learnPopupPage(title: string, message: string, opts: { status?: number; close?: boolean } = {}): Response {
	const script = opts.close ? `<script>setTimeout(function(){window.close()},1200)</script>` : "";
	const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>${standaloneCss("light")}</style></head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
<p><button type="button" onclick="window.close()">Close this window</button></p>
${script}
</body></html>`;
	return new Response(html, {
		status: opts.status ?? 200,
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" },
	});
}
