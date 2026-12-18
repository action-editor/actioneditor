/**
 * Best-effort social platform detection from a post URL. Returns a raw platform
 * key (e.g. "youtube", "tiktok"). Returns an empty string when the platform can't be determined.
 *
 * Safe to import from both client and server (pure, no dependencies).
 */
export function detectPlatformFromUrl(url: string | null | undefined): string {
	const raw = (url || "").trim();
	if (!raw) return "";

	let host = "";
	try {
		host = new URL(raw).hostname.replace(/^www\./, "").toLowerCase();
	} catch {
		host = "";
	}

	const u = raw.toLowerCase();
	const test = (needle: string) => host.includes(needle) || u.includes(needle);

	if (host === "youtu.be" || test("youtube.com") || u.includes("youtu.be")) return "youtube";
	if (test("tiktok.com")) return "tiktok";
	if (test("instagram.com")) return "instagram";
	if (host === "x.com" || u.includes("//x.com") || test("twitter.com")) return "x";
	if (host === "fb.watch" || test("facebook.com") || u.includes("fb.watch")) return "facebook";

	return "";
}
