/**
 * Social accounts a person types in, without a service to post through: a profile address, or a
 * handle and the platform it is on. They are kept in user_social_connections with no publisher
 * (NO_PUBLISHER), so nothing can post to them, and give way to the same account once it is
 * connected (./typed-accounts-store.ts). Pure and browser-safe.
 */

interface ProfilePlatform {
	id: string;
	label: string;
	hosts: readonly string[];
	/** The handle in a profile address's path, or null when the address is something else (a post, a search). */
	handleIn(path: readonly string[], query: URLSearchParams): string | null;
	url(handle: string): string;
}

const at = (part: string | undefined): string | null => (part?.startsWith("@") ? part.slice(1) : null);
/** The first part of the path, unless it is one of the site's own pages. */
const first =
	(...own: string[]) =>
	(path: readonly string[]): string | null =>
		path[0] && !own.includes(path[0].toLowerCase()) ? path[0].replace(/^@/, "") : null;

export const PROFILE_PLATFORMS: readonly ProfilePlatform[] = [
	{ id: "instagram", label: "Instagram", hosts: ["instagram.com"], handleIn: first("p", "reel", "reels", "explore", "stories", "tv", "accounts"), url: (h) => `https://www.instagram.com/${h}` },
	{ id: "tiktok", label: "TikTok", hosts: ["tiktok.com"], handleIn: (p) => at(p[0]), url: (h) => `https://www.tiktok.com/@${h}` },
	{
		id: "youtube",
		label: "YouTube",
		hosts: ["youtube.com"],
		handleIn: (p) => at(p[0]) ?? (["channel", "c", "user"].includes(p[0]) ? (p[1] ?? null) : null),
		url: (h) => (/^UC[\w-]{22}$/.test(h) ? `https://www.youtube.com/channel/${h}` : `https://www.youtube.com/@${h}`),
	},
	{
		id: "facebook",
		label: "Facebook",
		hosts: ["facebook.com", "fb.com"],
		handleIn: (p, q) => (p[0] === "profile.php" ? q.get("id") : first("watch", "groups", "share", "reel", "photo", "photo.php", "story.php", "events", "marketplace", "people", "login")(p)),
		url: (h) => `https://www.facebook.com/${h}`,
	},
	{ id: "x", label: "X", hosts: ["x.com", "twitter.com"], handleIn: first("home", "i", "search", "intent", "explore", "share", "hashtag"), url: (h) => `https://x.com/${h}` },
	{
		id: "linkedin",
		label: "LinkedIn",
		hosts: ["linkedin.com"],
		handleIn: (p) => (["in", "company", "school"].includes(p[0]) ? (p[1] ?? null) : null),
		url: (h) => `https://www.linkedin.com/in/${h}`,
	},
	{ id: "threads", label: "Threads", hosts: ["threads.net", "threads.com"], handleIn: (p) => at(p[0]), url: (h) => `https://www.threads.net/@${h}` },
	{ id: "pinterest", label: "Pinterest", hosts: ["pinterest.com"], handleIn: first("pin", "search", "ideas"), url: (h) => `https://www.pinterest.com/${h}` },
	{ id: "snapchat", label: "Snapchat", hosts: ["snapchat.com"], handleIn: (p) => at(p[0]) ?? (p[0] === "add" ? (p[1] ?? null) : null), url: (h) => `https://www.snapchat.com/add/${h}` },
	{ id: "bluesky", label: "Bluesky", hosts: ["bsky.app"], handleIn: (p) => (p[0] === "profile" ? (p[1] ?? null) : null), url: (h) => `https://bsky.app/profile/${h}` },
	{ id: "reddit", label: "Reddit", hosts: ["reddit.com"], handleIn: (p) => (["user", "u"].includes(p[0]) ? (p[1] ?? null) : null), url: (h) => `https://www.reddit.com/user/${h}` },
];

export const profilePlatformLabel = (id: string): string => PROFILE_PLATFORMS.find((p) => p.id === id)?.label ?? id;

export const MAX_TYPED_ACCOUNTS = 20;

export interface TypedAccount {
	platform: string;
	handle: string;
	profileUrl: string;
}

/**
 * What typed text means. `platform` is the person's pick from the list, used for a handle only: an
 * address says its own. `needs_platform`: a handle without a pick. `not_a_profile`: an address of a
 * site or page that is not a profile here. `bad_handle`: neither.
 */
export type TypedAccountResult = ({ ok: true } & TypedAccount) | { ok: false; problem: "needs_platform" | "not_a_profile" | "bad_handle" };

const HANDLE = /^[\p{L}\p{M}\p{N}._-]{1,100}$/u;

export function readTypedAccount(text: string, platform?: string | null): TypedAccountResult {
	const typed = text.trim();
	const address = asAddress(typed);
	if (address) {
		const host = address.hostname.toLowerCase();
		const site = PROFILE_PLATFORMS.find((p) => p.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
		const handle = site?.handleIn(pathParts(address), address.searchParams) ?? null;
		if (!site || !handle || !HANDLE.test(handle)) return { ok: false, problem: "not_a_profile" };
		// LinkedIn's company pages and people live at different addresses: keep the one that was typed.
		const profileUrl = site.id === "linkedin" ? `https://www.linkedin.com/${pathParts(address).slice(0, 2).map(encodeURIComponent).join("/")}` : site.url(handle);
		return { ok: true, platform: site.id, handle, profileUrl };
	}
	const handle = typed.replace(/^@/, "");
	if (!HANDLE.test(handle)) return { ok: false, problem: "bad_handle" };
	const picked = PROFILE_PLATFORMS.find((p) => p.id === platform);
	return picked ? { ok: true, platform: picked.id, handle, profileUrl: picked.url(handle) } : { ok: false, problem: "needs_platform" };
}

/** An address has a scheme, a path, or is a known site's name. "jane.bsky.social" is a handle. */
function asAddress(typed: string): URL | null {
	const scheme = /^https?:\/\//i.test(typed);
	const bare = typed.toLowerCase().replace(/^www\./, "");
	if (!scheme && !typed.includes("/") && !PROFILE_PLATFORMS.some((p) => p.hosts.includes(bare))) return null;
	try {
		return new URL(scheme ? typed : `https://${typed}`);
	} catch {
		return null;
	}
}

function pathParts(url: URL): string[] {
	return url.pathname
		.split("/")
		.filter(Boolean)
		.map((part) => {
			try {
				return decodeURIComponent(part);
			} catch {
				return part;
			}
		});
}
