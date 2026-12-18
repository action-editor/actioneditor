/**
 * Videos and embeds a page may show. Pages are public and served from this site's own domain,
 * so an embed is never an arbitrary address: only the services below, each
 * turned into that service's own player address here, on save and again when
 * drawn. Shared by the server and the editor's preview: no Node, no database.
 */

import { SOCIAL_EMBED_SERVICES, type SocialEmbed, socialEmbedFor } from "./social-embeds";

export type EmbedProvider = "youtube" | "vimeo" | "loom" | "spotify" | "maps" | "calendly" | "typeform" | "figma";

/** A player to draw in a frame: its address and its shape. */
export interface Embed {
	provider: EmbedProvider;
	src: string;
	/** Width / height; `height` instead for players of a fixed height (Spotify). */
	aspect: number;
	height?: number;
}

/** The services an embed block takes, for the editor's help text. */
export const EMBED_SERVICES = ["YouTube", "Vimeo", "Loom", "Spotify", "Google Maps", "Calendly", "Typeform", "Figma", ...SOCIAL_EMBED_SERVICES] as const;

const VIDEO_FILE = /\.(mp4|webm|mov|m4v)$/i;

function parse(raw: string): URL | null {
	if (!raw || raw.length > 500 || /[\s<>"]/.test(raw)) return null;
	try {
		const url = new URL(raw);
		return url.protocol === "https:" && !url.username && !url.password ? url : null;
	} catch {
		return null;
	}
}

const idOk = (id: string | null | undefined, re = /^[A-Za-z0-9_-]{6,20}$/) => (id && re.test(id) ? id : null);

/** A link to one of the services, as its player. Null for anything else. */
export function embedFor(raw: string): Embed | SocialEmbed | null {
	const u = parse(raw.trim());
	if (!u) return null;
	const host = u.hostname.toLowerCase().replace(/^(www|m)\./, "");
	if (host === "youtube.com" || host === "youtube-nocookie.com") {
		const short = u.pathname.startsWith("/shorts/");
		const id = idOk(u.searchParams.get("v")) ?? idOk(u.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1]);
		return id ? { provider: "youtube", src: `https://www.youtube-nocookie.com/embed/${id}`, aspect: short ? 9 / 16 : 16 / 9 } : null;
	}
	if (host === "youtu.be") {
		const id = idOk(u.pathname.slice(1).split("/")[0]);
		return id ? { provider: "youtube", src: `https://www.youtube-nocookie.com/embed/${id}`, aspect: 16 / 9 } : null;
	}
	if (host === "vimeo.com" || host === "player.vimeo.com") {
		const id = u.pathname.match(/(?:^|\/)(\d{5,12})(?:\/|$)/)?.[1];
		return id ? { provider: "vimeo", src: `https://player.vimeo.com/video/${id}`, aspect: 16 / 9 } : null;
	}
	if (host === "loom.com") {
		const id = idOk(u.pathname.match(/^\/(?:share|embed)\/([0-9a-f]+)/i)?.[1], /^[0-9a-f]{16,40}$/i);
		return id ? { provider: "loom", src: `https://www.loom.com/embed/${id}`, aspect: 16 / 9 } : null;
	}
	if (host === "open.spotify.com") {
		const m = u.pathname.match(/^\/(?:embed\/)?(track|album|playlist|episode|show)\/([A-Za-z0-9]{10,40})/);
		if (!m) return null;
		return { provider: "spotify", src: `https://open.spotify.com/embed/${m[1]}/${m[2]}`, aspect: 0, height: m[1] === "track" || m[1] === "episode" ? 152 : 352 };
	}
	if (host === "google.com" && u.pathname === "/maps/embed") {
		const pb = u.searchParams.get("pb");
		if (!pb || !/^[A-Za-z0-9!._%:-]{10,2000}$/.test(pb)) return null;
		return { provider: "maps", src: `https://www.google.com/maps/embed?pb=${pb}`, aspect: 4 / 3 };
	}
	if (host === "calendly.com") {
		const path = u.pathname.replace(/\/+$/, "");
		if (!/^\/[A-Za-z0-9_-]{2,60}(\/[A-Za-z0-9_-]{1,80})?$/.test(path)) return null;
		return { provider: "calendly", src: `https://calendly.com${path}?hide_gdpr_banner=1`, aspect: 4 / 5 };
	}
	if (host === "form.typeform.com" || /^[a-z0-9-]{1,60}\.typeform\.com$/.test(host)) {
		const id = idOk(u.pathname.match(/^\/to\/([A-Za-z0-9]+)/)?.[1], /^[A-Za-z0-9]{4,20}$/);
		return id ? { provider: "typeform", src: `https://form.typeform.com/to/${id}`, aspect: 4 / 3 } : null;
	}
	if (host === "figma.com") {
		if (!/^\/(file|design|proto|board)\/[A-Za-z0-9]{10,40}(\/|$)/.test(u.pathname)) return null;
		const clean = `https://www.figma.com${u.pathname}${u.search}`;
		return { provider: "figma", src: `https://www.figma.com/embed?embed_host=share&url=${encodeURIComponent(clean)}`, aspect: 16 / 9 };
	}
	return socialEmbedFor(u, host);
}

/** Whether an embed is a social post, drawn by components/pages/social-post.tsx. */
export function isSocialEmbed(embed: Embed | SocialEmbed): embed is SocialEmbed {
	return "link" in embed;
}

/** A video block's address: a video file on this site or an https one, or a YouTube, Vimeo or Loom link. */
export type VideoSource = { kind: "file"; src: string } | { kind: "player"; embed: Embed };

export function videoFor(raw: string): VideoSource | null {
	const text = raw.trim();
	if (!text) return null;
	const embed = embedFor(text);
	if (embed) return !isSocialEmbed(embed) && (embed.provider === "youtube" || embed.provider === "vimeo" || embed.provider === "loom") ? { kind: "player", embed } : null;
	let path: string;
	if (/^\/(?!\/|\\)/.test(text)) {
		if (text.length > 500 || /[\s<>"]/.test(text)) return null;
		path = text.split(/[?#]/)[0];
	} else {
		const u = parse(text);
		if (!u) return null;
		path = u.pathname;
	}
	return VIDEO_FILE.test(path) ? { kind: "file", src: text } : null;
}

/** What a frame may do: run the player, open its own links, go full screen; never reach this site. */
export const EMBED_SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation allow-forms";
export const EMBED_ALLOW = "autoplay; encrypted-media; picture-in-picture; fullscreen; clipboard-write";
