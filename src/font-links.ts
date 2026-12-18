/**
 * The `<link>` tags that load a Google Fonts stylesheet, for a route's `head`.
 * The marketing pages load their fonts this way, not from their CSS, so the
 * order of CSS layers cannot get in the way.
 */
export function googleFontLinks(families: string): Record<string, string>[] {
	return [
		{ rel: "preconnect", href: "https://fonts.googleapis.com" },
		{ rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
		{ rel: "stylesheet", href: `https://fonts.googleapis.com/css2?${families}&display=swap` },
	];
}
