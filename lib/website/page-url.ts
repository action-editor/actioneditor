/**
 * A website page's address in one spelling. No network and no Node, so the
 * tab can use it too (lib/local-web-sources/core.ts).
 */

export function siteHostKey(hostname: string): string {
	return hostname.toLowerCase().replace(/^www\./, "");
}

export function canonicalPageUrl(raw: string, base?: string): string {
	const url = new URL(raw, base);
	url.hash = "";
	if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
		url.pathname = url.pathname.replace(/\/+$/, "");
	}
	return url.toString();
}
