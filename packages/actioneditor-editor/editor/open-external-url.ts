/**
 * Open a URL in a new tab. GHL Custom Pages trap `target=_blank` links, so
 * the editor opens outside links through here.
 */
export function openExternalUrl(url: string): void {
	if (typeof window === "undefined") return;
	const href = url.trim();
	if (!href) return;
	window.open(href, "_blank", "noopener,noreferrer");
}
