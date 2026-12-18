/**
 * Embed-only classifier for inspiration libraries.
 * Extractor hosts are ALLOWED here (we store an embed id, never fetch bytes).
 * source_add / classifyMediaLink stays rejected for those hosts.
 */

import { classifyMediaLink } from "@/lib/mcp/classify-media-link";

export type InspirationEmbed =
	| {
			ok: true;
			platform: string;
			canonicalUrl: string;
			embedId: string;
			embedSrc: string;
	  }
	| { ok: false; reason: string };

const YT_WATCH = /(?:youtube\.com\/watch\?.*v=|youtu\.be\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{6,})/i;
const TIKTOK = /tiktok\.com\/@[^/]+\/video\/(\d+)/i;
const IG = /instagram\.com\/(?:reel|p|tv)\/([A-Za-z0-9_-]+)/i;
const FB = /facebook\.com\/(?:watch\/?\?v=|reel\/|.*\/videos\/)(\d+)/i;
const X = /(?:twitter\.com|x\.com)\/[^/]+\/status\/(\d+)/i;

export const INSPIRATION_EMBED_GUIDANCE =
	"We embed the original on the platform. We don't download or add it to My Files.";

export function classifyInspirationEmbed(raw: string): InspirationEmbed {
	const url = raw.trim();
	if (!url) return { ok: false, reason: "Paste a video URL." };

	let parsed: URL;
	try {
		parsed = new URL(url.startsWith("http") ? url : `https://${url}`);
	} catch {
		return { ok: false, reason: "That isn't a valid URL." };
	}

	const href = parsed.href;
	const yt = href.match(YT_WATCH);
	if (yt?.[1]) {
		return {
			ok: true,
			platform: "youtube",
			canonicalUrl: `https://www.youtube.com/watch?v=${yt[1]}`,
			embedId: yt[1],
			embedSrc: `https://www.youtube-nocookie.com/embed/${yt[1]}`,
		};
	}
	const tt = href.match(TIKTOK);
	if (tt?.[1]) {
		return {
			ok: true,
			platform: "tiktok",
			canonicalUrl: href.split("?")[0],
			embedId: tt[1],
			embedSrc: `https://www.tiktok.com/embed/v2/${tt[1]}`,
		};
	}
	const ig = href.match(IG);
	if (ig?.[1]) {
		return {
			ok: true,
			platform: "instagram",
			canonicalUrl: href.split("?")[0],
			embedId: ig[1],
			embedSrc: `https://www.instagram.com/p/${ig[1]}/embed`,
		};
	}
	const fb = href.match(FB);
	if (fb?.[1]) {
		return {
			ok: true,
			platform: "facebook",
			canonicalUrl: href.split("?")[0],
			embedId: fb[1],
			embedSrc: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(href)}`,
		};
	}
	const x = href.match(X);
	if (x?.[1]) {
		return {
			ok: true,
			platform: "x",
			canonicalUrl: href.split("?")[0],
			embedId: x[1],
			embedSrc: `https://platform.twitter.com/embed/Tweet.html?id=${x[1]}`,
		};
	}

	const classified = classifyMediaLink(href);
	if (classified.kind === "direct-media") {
		return {
			ok: false,
			reason: `${INSPIRATION_EMBED_GUIDANCE} Direct media files belong in My Files, not an inspiration library.`,
		};
	}
	return {
		ok: false,
		reason: `We can embed YouTube, TikTok, Instagram, Facebook, or X videos. ${INSPIRATION_EMBED_GUIDANCE}`,
	};
}

export type FollowedAccount =
	| { ok: true; platform: string; handle: string; profileUrl: string }
	| { ok: false; reason: string };

export function classifyFollowedAccount(raw: string): FollowedAccount {
	const s = raw.trim();
	if (!s) return { ok: false, reason: "Paste a profile URL or @handle." };
	try {
		const href = s.startsWith("http") ? s : `https://${s.replace(/^@/, "")}`;
		const u = new URL(href.includes(".") ? href : `https://www.youtube.com/@${s.replace(/^@/, "")}`);
		const host = u.hostname.replace(/^www\./, "");
		if (host.endsWith("youtube.com") || host === "youtu.be") {
			const handle =
				u.pathname.match(/@([^/]+)/)?.[1] ??
				u.searchParams.get("channel") ??
				u.pathname.split("/").filter(Boolean).pop() ??
				"";
			if (!handle) return { ok: false, reason: "Couldn't read a YouTube handle." };
			return {
				ok: true,
				platform: "youtube",
				handle: handle.replace(/^@/, ""),
				profileUrl: `https://www.youtube.com/@${handle.replace(/^@/, "")}`,
			};
		}
		if (host.endsWith("tiktok.com")) {
			const handle = u.pathname.match(/@([^/]+)/)?.[1] ?? "";
			if (!handle) return { ok: false, reason: "Couldn't read a TikTok handle." };
			return { ok: true, platform: "tiktok", handle, profileUrl: `https://www.tiktok.com/@${handle}` };
		}
		if (host.endsWith("instagram.com")) {
			const handle = u.pathname.split("/").filter(Boolean)[0] ?? "";
			if (!handle || handle === "p" || handle === "reel") {
				return { ok: false, reason: "Couldn't read an Instagram handle." };
			}
			return { ok: true, platform: "instagram", handle, profileUrl: `https://www.instagram.com/${handle}` };
		}
		if (host === "x.com" || host === "twitter.com") {
			const handle = u.pathname.split("/").filter(Boolean)[0] ?? "";
			if (!handle) return { ok: false, reason: "Couldn't read an X handle." };
			return { ok: true, platform: "x", handle, profileUrl: `https://x.com/${handle}` };
		}
	} catch {
		/* bare handle */
	}
	const handle = s.replace(/^@/, "").replace(/[^A-Za-z0-9._]/g, "");
	if (handle.length >= 2) {
		return {
			ok: true,
			platform: "youtube",
			handle,
			profileUrl: `https://www.youtube.com/@${handle}`,
		};
	}
	return { ok: false, reason: "Couldn't parse a profile to follow." };
}
