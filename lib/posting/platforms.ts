/**
 * What each social platform takes, in one place.
 * The review card, the account pickers and AI copy read it; a publisher's own
 * `platforms` entry (integrations/<id>/publisher.ts) can only narrow it.
 * Adding a platform is one entry here.
 *
 * Pure and client-safe.
 */

import { normalizePlatform } from "./types";

export interface PlatformInfo {
	id: string;
	label: string;
	/** A one- or two-character badge when there is no logo. */
	icon: string;
	/** The longest caption, in characters. */
	captionMax: number;
	/** The longest title; 0 when the platform posts no title. */
	titleMax: number;
	/** The platform shows a title (YouTube, Pinterest, Reddit, Google Business events). */
	usesTitle: boolean;
	/** What the `privacyLevel` setting may be, where the platform has one. */
	privacyLevels?: readonly string[];
}

const PLATFORMS: readonly PlatformInfo[] = [
	{ id: "youtube", label: "YouTube", icon: "▶", captionMax: 5000, titleMax: 100, usesTitle: true, privacyLevels: ["public", "unlisted", "private"] },
	{
		id: "tiktok",
		label: "TikTok",
		icon: "♪",
		captionMax: 2200,
		titleMax: 90,
		usesTitle: false,
		privacyLevels: ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"],
	},
	{ id: "instagram", label: "Instagram", icon: "IG", captionMax: 2200, titleMax: 0, usesTitle: false },
	{ id: "facebook", label: "Facebook", icon: "f", captionMax: 500, titleMax: 0, usesTitle: false },
	{ id: "x", label: "X", icon: "𝕏", captionMax: 280, titleMax: 0, usesTitle: false },
	{ id: "threads", label: "Threads", icon: "@", captionMax: 500, titleMax: 0, usesTitle: false },
	{ id: "bluesky", label: "Bluesky", icon: "🦋", captionMax: 300, titleMax: 0, usesTitle: false },
	{ id: "linkedin", label: "LinkedIn", icon: "in", captionMax: 3000, titleMax: 0, usesTitle: false },
	{ id: "pinterest", label: "Pinterest", icon: "P", captionMax: 500, titleMax: 100, usesTitle: true },
	{ id: "reddit", label: "Reddit", icon: "r", captionMax: 40000, titleMax: 300, usesTitle: true },
	{ id: "google_business", label: "Google Business", icon: "G", captionMax: 1500, titleMax: 58, usesTitle: true },
	{ id: "discord", label: "Discord", icon: "D", captionMax: 2000, titleMax: 0, usesTitle: false },
	{ id: "telegram", label: "Telegram", icon: "T", captionMax: 4096, titleMax: 0, usesTitle: false },
	{ id: "mastodon", label: "Mastodon", icon: "M", captionMax: 500, titleMax: 0, usesTitle: false },
	{ id: "wordpress", label: "WordPress", icon: "W", captionMax: 500000, titleMax: 200, usesTitle: true },
	{ id: "lemmy", label: "Lemmy", icon: "L", captionMax: 50000, titleMax: 200, usesTitle: true },
	{ id: "slack", label: "Slack", icon: "S", captionMax: 40000, titleMax: 0, usesTitle: false },
	{ id: "nostr", label: "Nostr", icon: "N", captionMax: 32768, titleMax: 0, usesTitle: false },
	{ id: "devto", label: "Dev.to", icon: "DEV", captionMax: 250000, titleMax: 128, usesTitle: true },
	{ id: "hashnode", label: "Hashnode", icon: "H", captionMax: 100000, titleMax: 250, usesTitle: true },
	{ id: "whop", label: "Whop", icon: "Wh", captionMax: 20000, titleMax: 200, usesTitle: true },
	{ id: "listmonk", label: "Listmonk", icon: "✉", captionMax: 200000, titleMax: 500, usesTitle: true },
];

const BY_ID = new Map(PLATFORMS.map((p) => [p.id, p]));

/** Every platform we know, in the order pickers show them. */
export function allPlatforms(): readonly PlatformInfo[] {
	return PLATFORMS;
}

/** What a platform takes. An unknown id gets its own name and generous limits, never another platform's. */
export function platformInfo(platform: string | null | undefined): PlatformInfo {
	const id = normalizePlatform(platform);
	const known = BY_ID.get(id);
	if (known) return known;
	const label = id ? id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "Other";
	return { id, label, icon: label.slice(0, 1) || "?", captionMax: 2200, titleMax: 100, usesTitle: false };
}

/**
 * Why a platform would not take the privacy these settings name, or null. One it
 * does not know, or one under another name, was dropped: the post went out public.
 */
export function privacyProblem(platform: string | null | undefined, settings: Record<string, unknown>): string | null {
	const { id, label, privacyLevels } = platformInfo(platform);
	if (!privacyLevels) return null;
	const levels = privacyLevels.map((level) => `"${level}"`).join(", ");
	const misnamed = ["privacy", "visibility", "privacy_level", "privacy_status"].find((key) => key in settings);
	if (misnamed) return `${label}'s privacy setting is called privacyLevel (${levels}), not ${misnamed}.`;
	const level = settings.privacyLevel || (id === "youtube" ? settings.privacyStatus : undefined);
	if (!level || privacyLevels.some((known) => known.toLowerCase() === String(level).trim().toLowerCase())) return null;
	return `${label} has no privacy "${String(level)}". privacyLevel is one of ${levels}.`;
}

/** A publisher's own limits, where it has them, narrow the platform's. */
export function platformLimits(
	platform: string,
	publisherSupport?: { captionMax?: number; titleMax?: number } | null,
): { captionMax: number; titleMax: number } {
	const info = platformInfo(platform);
	const narrow = (a: number, b?: number) => (b && b > 0 ? (a > 0 ? Math.min(a, b) : b) : a);
	return {
		captionMax: narrow(info.captionMax, publisherSupport?.captionMax),
		titleMax: narrow(info.titleMax, publisherSupport?.titleMax),
	};
}
