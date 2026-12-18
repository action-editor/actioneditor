/**
 * URLs the editor host may block first-load on (images / audio blobs).
 * Merge tokens, relative paths, and placeholder CDNs are not real media.
 */

const PLACEHOLDER_HOSTS = new Set(["placehold.co", "via.placeholder.com"]);

export function isEagerlyFetchableMediaUrl(
	url: string | null | undefined,
): boolean {
	const src = (url ?? "").trim();
	if (!src || src.includes("{{")) return false;
	if (src.startsWith("blob:") || src.startsWith("data:")) return false;
	let parsed: URL;
	try {
		parsed = new URL(src);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const host = parsed.hostname.toLowerCase();
	if (PLACEHOLDER_HOSTS.has(host) || host.endsWith(".placehold.co")) return false;
	return true;
}

export const EAGER_MEDIA_FETCH_MS = 8_000;
