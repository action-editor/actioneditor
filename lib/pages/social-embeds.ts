/**
 * Social posts a page may show:
 * a post's public link turned into that network's own embed address. Only
 * networks with an embed that needs no script on our page, no key and no
 * lookup on our server (checked against each network, 2026-12-16).
 *
 * No embed exists for the other places the app posts to: Discord, Dev.to and
 * Lemmy refuse to be framed; Slack, Google Business, Hashnode, Whop, Listmonk
 * and Nostr have none of their own. A WordPress post has one, but on any
 * domain at all, and an embed is never an arbitrary site (./embeds.ts).
 *
 * Most networks tell the page how tall the post is: `embedHeight` reads that.
 * Pure: no Node, no database, safe in the browser.
 */

export type SocialProvider =
	| "x"
	| "tiktok"
	| "instagram"
	| "facebook"
	| "linkedin"
	| "threads"
	| "bluesky"
	| "pinterest"
	| "reddit"
	| "telegram"
	| "mastodon";

export interface SocialEmbed {
	provider: SocialProvider;
	/** "" until the browser has looked up `blueskyHandle`. */
	src: string;
	aspect: number;
	height?: number;
	/** The widest the post is drawn, in pixels: posts are made for a phone-sized column. */
	maxWidth: number;
	/** Bluesky's embed takes an account's permanent id; a link has its handle. The browser looks it up. */
	blueskyHandle?: string;
	/** The post's own page, shown as a link while there is no frame. */
	link: string;
}

/** Their names, for the editor's help text. */
export const SOCIAL_EMBED_SERVICES = ["X", "Instagram", "TikTok", "Facebook", "LinkedIn", "Threads", "Bluesky", "Pinterest", "Reddit", "Telegram", "Mastodon"] as const;

/**
 * Mastodon is thousands of sites. Only these large ones: taking any domain
 * would let a page frame any site at all.
 */
const MASTODON_HOSTS = new Set([
	"mastodon.social",
	"mastodon.online",
	"mstdn.social",
	"mastodon.world",
	"mas.to",
	"hachyderm.io",
	"fosstodon.org",
	"infosec.exchange",
	"techhub.social",
]);

const DID = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]{3,100})$/;
const RKEY = /^[A-Za-z0-9._~-]{1,60}$/;

/** The embed address of a Bluesky post, once its account's permanent id is known. Null for anything that is not one. */
export function blueskySrc(did: string, link: string): string | null {
	const rkey = link.match(/\/post\/([^/?#]+)/)?.[1] ?? "";
	return DID.test(did) && RKEY.test(rkey) ? `https://embed.bsky.app/embed/${did}/app.bsky.feed.post/${rkey}` : null;
}

/** A public post's link as its embed. `u` is an https address; `host` is its host without www. or m. Null for anything else. */
export function socialEmbedFor(u: URL, host: string): SocialEmbed | null {
	const path = u.pathname.replace(/\/+$/, "");
	const at = (re: RegExp) => path.match(re);
	const link = `https://${u.hostname}${path}`;

	if (host === "x.com" || host === "twitter.com" || host === "mobile.twitter.com") {
		const id = at(/^\/(?:[A-Za-z0-9_]{1,20}|i\/web)\/status\/(\d{1,25})(?:\/|$)/)?.[1];
		return id ? { provider: "x", src: `https://platform.twitter.com/embed/Tweet.html?id=${id}&dnt=true`, aspect: 0, height: 600, maxWidth: 550, link } : null;
	}
	if (host === "tiktok.com") {
		const id = at(/^\/@[^/]+\/(?:video|photo)\/(\d{10,25})$/)?.[1];
		return id ? { provider: "tiktok", src: `https://www.tiktok.com/player/v1/${id}`, aspect: 9 / 16, maxWidth: 325, link } : null;
	}
	if (host === "instagram.com") {
		const m = at(/^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reel|tv)\/([A-Za-z0-9_-]{5,40})$/);
		return m ? { provider: "instagram", src: `https://www.instagram.com/${m[1]}/${m[2]}/embed/captioned/`, aspect: 0, height: 800, maxWidth: 540, link } : null;
	}
	if (host === "facebook.com") {
		const id = (key: string) => (/^[A-Za-z0-9]{5,90}$/.test(u.searchParams.get(key) ?? "") ? u.searchParams.get(key) : null);
		const reel = at(/^\/reel\/(\d{5,25})$/)?.[1];
		const watch = path === "/watch" ? id("v") : null;
		const movie = reel ? null : watch ? `/watch/?v=${watch}` : (at(/^\/[A-Za-z0-9.]{2,80}\/videos\/(?:[^/]+\/)?\d{5,25}$/)?.[0] ?? null);
		const permalink = path === "/permalink.php" && id("story_fbid") && id("id") ? `/permalink.php?story_fbid=${id("story_fbid")}&id=${id("id")}` : null;
		const post = permalink ?? at(/^\/(?:groups\/)?[A-Za-z0-9.]{2,80}\/(?:posts|permalink)\/(?:[^/]+\/)?[A-Za-z0-9]{5,90}$/)?.[0];
		const of = (kind: "post" | "video", to: string) => `https://www.facebook.com/plugins/${kind}.php?href=${encodeURIComponent(`https://www.facebook.com${to}`)}&show_text=${kind === "post"}`;
		if (reel) return { provider: "facebook", src: of("video", `/reel/${reel}`), aspect: 9 / 16, maxWidth: 350, link };
		if (movie) return { provider: "facebook", src: of("video", movie), aspect: 16 / 9, maxWidth: 750, link: `https://www.facebook.com${movie}` };
		return post ? { provider: "facebook", src: of("post", post), aspect: 0, height: 600, maxWidth: 500, link: `https://www.facebook.com${post}` } : null;
	}
	if (host === "linkedin.com") {
		// The kind and the number belong together: the same number under another kind is no post.
		const m =
			at(/^\/(?:embed\/)?feed\/update\/urn:li:(activity|share|ugcPost):(\d{10,25})$/) ??
			at(/^\/posts\/[^/]+-(activity|share|ugcPost)-(\d{10,25})(?:-[A-Za-z0-9_-]{1,12})?$/);
		return m ? { provider: "linkedin", src: `https://www.linkedin.com/embed/feed/update/urn:li:${m[1]}:${m[2]}`, aspect: 0, height: 600, maxWidth: 504, link } : null;
	}
	if (host === "threads.com" || host === "threads.net") {
		const m = at(/^\/@([A-Za-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]{5,40})$/);
		return m ? { provider: "threads", src: `https://www.threads.com/@${m[1]}/post/${m[2]}/embed`, aspect: 0, height: 600, maxWidth: 550, link } : null;
	}
	if (host === "bsky.app") {
		const m = at(/^\/profile\/([A-Za-z0-9.:-]{3,253})\/post\/([^/]+)$/);
		if (!m || !RKEY.test(m[2])) return null;
		const base = { provider: "bluesky" as const, aspect: 0, height: 400, maxWidth: 600, link };
		if (DID.test(m[1])) return { ...base, src: blueskySrc(m[1], path) ?? "" };
		return /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(m[1]) ? { ...base, src: "", blueskyHandle: m[1].toLowerCase() } : null;
	}
	if (/^(?:[a-z]{2}\.)?pinterest\.(?:com|ca|co\.uk|de|fr|es|it|pt|ie|at|ch|se|dk|nz|ph|jp|com\.au|com\.mx)$/.test(host)) {
		const id = at(/^\/pin\/(?:[^/]*--)?(\d{8,25})$/)?.[1];
		return id ? { provider: "pinterest", src: `https://assets.pinterest.com/ext/embed.html?id=${id}`, aspect: 0, height: 600, maxWidth: 345, link } : null;
	}
	if (host === "reddit.com" || host === "old.reddit.com" || host === "new.reddit.com") {
		const m = at(/^\/r\/([A-Za-z0-9_]{2,30})\/comments\/([a-z0-9]{4,12})(?:\/[^/]*)?$/);
		return m ? { provider: "reddit", src: `https://embed.reddit.com/r/${m[1]}/comments/${m[2]}/`, aspect: 0, height: 320, maxWidth: 640, link } : null;
	}
	if (host === "t.me" || host === "telegram.me") {
		const m = at(/^\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,31})\/(\d{1,12})$/);
		return m ? { provider: "telegram", src: `https://t.me/${m[1]}/${m[2]}?embed=1`, aspect: 0, height: 600, maxWidth: 550, link } : null;
	}
	if (MASTODON_HOSTS.has(host)) {
		const m = at(/^\/@([A-Za-z0-9_.-]{1,60})\/(\d{10,25})$/);
		return m ? { provider: "mastodon", src: `https://${host}/@${m[1]}/${m[2]}/embed`, aspect: 0, height: 400, maxWidth: 550, link } : null;
	}
	return null;
}

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2500;

/**
 * The height in a message a network's frame sent, or null when it says nothing
 * about height. The caller has checked that the message came from that frame.
 */
export function embedHeight(provider: string, data: unknown): number | null {
	let value = data;
	if (typeof value === "string" && value.length < 5000 && value.trim().startsWith("{")) {
		try {
			value = JSON.parse(value);
		} catch {
			return null;
		}
	}
	const o = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
	const inside = (v: unknown, key: string) => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined);
	let height: unknown;
	if (provider === "x") {
		const call = o["twttr.embed"];
		const params = inside(call, "params");
		height = inside(call, "method") === "twttr.private.resize" && Array.isArray(params) ? inside(params[0], "height") : undefined;
	} else if (provider === "instagram") height = o.type === "MEASURE" ? inside(o.details, "height") : undefined;
	else if (provider === "threads") height = value;
	else if (provider === "bluesky") height = o.height;
	else if (provider === "reddit") height = o.type === "resize.embed" ? o.data : undefined;
	else if (provider === "telegram") height = o.event === "resize" ? o.height : undefined;
	else if (provider === "mastodon") height = o.type === "setHeight" ? o.height : undefined;
	const n = typeof height === "number" || (typeof height === "string" && /^\d+(\.\d+)?$/.test(height)) ? Number(height) : Number.NaN;
	return Number.isFinite(n) && n > 0 ? Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(n))) : null;
}

/** YouTube's error numbers for a video that is not there, is private, or may not be shown on other sites. Its other errors can pass. */
const YOUTUBE_GONE = new Set([2, 100, 101, 150]);

/**
 * Whether a frame says its post cannot be shown: removed, private, or not allowed on other sites.
 * X, TikTok and YouTube say so (checked against each, 2026-12-28); the others show their own notice.
 */
export function embedMissing(provider: string, data: unknown): boolean {
	let value = data;
	if (provider === "youtube" && typeof value === "string" && value.length < 5000) {
		try {
			value = JSON.parse(value);
		} catch {
			return false;
		}
	}
	if (!value || typeof value !== "object") return false;
	const o = value as Record<string, unknown>;
	const inside = (v: unknown, key: string) => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined);
	if (provider === "x") return inside(o["twttr.embed"], "method") === "twttr.private.no_results";
	if (provider === "tiktok") return o.type === "onPlayerError" && inside(o.value, "errorType") === "INVALID_VIDEO";
	return provider === "youtube" && o.event === "onError" && YOUTUBE_GONE.has(Number(o.info));
}

/** The frames that always speak once they are open. When one of these stays silent, something blocked it: an ad blocker, an office network. */
export const SPEAKING_EMBEDS: ReadonlySet<string> = new Set(["x", "tiktok", "youtube"]);
/** How long after a frame has loaded its silence counts. */
export const SILENT_AFTER_MS = 8000;
