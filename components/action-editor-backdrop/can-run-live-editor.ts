/**
 * Whether this device should run the live editor signed out: reduced motion
 * and browsers without WebGL or WebCodecs get a poster instead, and so do
 * phones unless the caller allows them. Shared by the sign-up backdrop (a
 * demo behind the card: phones keep the poster) and the guest editor page
 * (phones edit and export locally, and run the AI models their browser can hold).
 */
export function canRunLiveEditor(
	opts: { allowReducedMotion?: boolean; allowPhones?: boolean } = {},
): boolean {
	if (typeof window === "undefined") return false;
	if (!opts.allowPhones && window.matchMedia("(max-width: 767px)").matches) return false;
	if (!opts.allowReducedMotion && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
		return false;
	}
	// iOS 16.4+ and Android Chrome have both; older devices keep the poster.
	if (!("VideoDecoder" in window)) return false;
	try {
		const canvas = document.createElement("canvas");
		if (!(canvas.getContext("webgl2") || canvas.getContext("webgl"))) return false;
	} catch {
		return false;
	}
	return true;
}
