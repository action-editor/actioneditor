/**
 * Build a same-origin proxy URL for a social-platform avatar so the browser
 * never makes the cross-origin request that logs 403s for expired/hotlink-
 * protected CDN URLs. The proxy (/api/social-avatar) always returns a valid
 * image — the upstream bytes when reachable, or an initials SVG fallback.
 *
 * `name` seeds the fallback initials/colour when the upstream can't be fetched.
 */
export function proxiedAvatarUrl(
	url: string | null | undefined,
	name?: string | null,
): string | undefined {
	if (!url) return undefined;
	// Already proxied or a data/blob URI — leave as-is.
	if (url.startsWith("/api/social-avatar") || url.startsWith("data:") || url.startsWith("blob:")) {
		return url;
	}
	const params = new URLSearchParams({ url });
	if (name) params.set("name", name);
	return `/api/social-avatar?${params.toString()}`;
}
