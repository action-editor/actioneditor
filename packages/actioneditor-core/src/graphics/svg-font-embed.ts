/**
 * The page's hook for fonts inside SVG graphics.
 *
 * An SVG clip is drawn as an image of its markup, and an SVG image is a
 * document of its own: it cannot use the page's web fonts, only fonts
 * installed on the computer. The page (lib/fonts/markup-fonts.ts) sets an
 * embedder that puts @font-face rules with the font files inlined into the
 * markup, so the graphic's text draws in the face it names. With no embedder
 * the markup is drawn as it is.
 */

/** Markup in, markup with its fonts inlined out. Synchronous: it runs per frame. */
export type SvgFontEmbedder = (svgMarkup: string) => string;

let embedder: SvgFontEmbedder | null = null;

export function setSvgFontEmbedder(fn: SvgFontEmbedder | null): void {
	embedder = fn;
}

/** The markup to turn into an image: with its fonts inlined when the page has them ready. */
export function embedSvgFonts(svgMarkup: string): string {
	if (!embedder) return svgMarkup;
	try {
		return embedder(svgMarkup);
	} catch {
		return svgMarkup;
	}
}
