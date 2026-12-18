/**
 * The social platforms' own brand colours, in one place. These are fixed by
 * each platform, so they are the one set of colours in the app that does not
 * come from the theme (app/theme). Everything that shows a platform tile,
 * badge or outline reads them from here.
 *
 * `color` is the brand colour, `on` is what reads on top of it, and
 * `background` replaces `color` as a tile fill where the brand is a gradient.
 * Brands that are black or white are marked `neutral`: their badge uses the
 * theme's gray so it shows in both the light and the dark theme.
 */

export type PlatformBrand = {
	color: string;
	on: string;
	background?: string;
	neutral?: boolean;
};

const WHITE = "#ffffff";
const BLACK = "#000000";

export const PLATFORM_BRAND: Record<string, PlatformBrand> = {
	tiktok: { color: BLACK, on: WHITE, neutral: true },
	instagram: {
		color: "#E4405F",
		on: WHITE,
		background: "linear-gradient(45deg, #f09433 0%, #e6683c 25%, #dc2743 50%, #cc2366 75%, #bc1888 100%)",
	},
	linkedin: { color: "#0A66C2", on: WHITE },
	x: { color: BLACK, on: WHITE, neutral: true },
	twitter: { color: "#1DA1F2", on: WHITE },
	facebook: { color: "#1877F2", on: WHITE },
	youtube: { color: "#FF0000", on: WHITE },
	threads: { color: BLACK, on: WHITE, neutral: true },
	pinterest: { color: "#E60023", on: WHITE },
	snapchat: { color: "#FFFC00", on: BLACK },
	bluesky: { color: "#0085FF", on: WHITE },
	reddit: { color: "#FF4500", on: WHITE },
	quora: { color: "#B92B27", on: WHITE },
	newsletter: { color: "#0EA5E9", on: WHITE },
	google: { color: "#4285F4", on: WHITE },
	google_business: { color: "#4285F4", on: WHITE },
	discord: { color: "#5865F2", on: WHITE },
	telegram: { color: "#26A5E4", on: WHITE },
	mastodon: { color: "#6364FF", on: WHITE },
	wordpress: { color: "#21759B", on: WHITE },
	lemmy: { color: "#00BC8C", on: WHITE },
	slack: { color: "#4A154B", on: WHITE },
	nostr: { color: "#8E30EB", on: WHITE },
	devto: { color: BLACK, on: WHITE, neutral: true },
	hashnode: { color: "#2962FF", on: WHITE },
	whop: { color: "#FA4616", on: WHITE },
	listmonk: { color: "#0055D4", on: WHITE },
	other: { color: "var(--gray-9)", on: WHITE, neutral: true },
};

function key(slug: string | undefined | null): string {
	return (slug ?? "").trim().toLowerCase();
}

/** True when the platform has a brand entry of its own. */
export function hasPlatformBrand(slug: string | undefined | null): boolean {
	const k = key(slug);
	return k in PLATFORM_BRAND && k !== "other";
}

/** The platform's brand, or the neutral gray one when it has none. */
export function platformBrand(slug: string | undefined | null): PlatformBrand {
	return PLATFORM_BRAND[key(slug)] ?? PLATFORM_BRAND.other;
}

/**
 * The brand colour as an outline or accent. Black brands give the theme's
 * strongest gray, so the outline shows on a dark page too.
 */
export function platformAccent(slug: string | undefined | null): string {
	const brand = platformBrand(slug);
	return brand.neutral ? "var(--gray-12)" : brand.color;
}

/** A soft fill in the brand colour, for a badge or an icon tile behind brand-coloured text. */
export function platformTint(slug: string | undefined | null, percent = 14): string {
	const brand = platformBrand(slug);
	if (brand.neutral) return "var(--gray-a3)";
	return `color-mix(in srgb, ${brand.color} ${percent}%, transparent)`;
}

/**
 * Brand-coloured text that stays readable on the page in both themes: the
 * brand colour pulled part of the way towards the page's text colour.
 */
export function platformText(slug: string | undefined | null): string {
	const brand = platformBrand(slug);
	if (brand.neutral) return "var(--gray-12)";
	return `color-mix(in srgb, ${brand.color} 70%, var(--gray-12))`;
}

/** Fill and text for a small badge naming the platform. */
export function platformBadge(slug: string | undefined | null): { background: string; color: string } {
	return { background: platformTint(slug), color: platformText(slug) };
}
