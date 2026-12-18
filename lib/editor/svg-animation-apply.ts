/**
 * Apply persisted `__OPENREEL_EXT__.svgAnimations` onto a reconstructed SVG
 * clip. Shared by reconstruct-template-graphics and the editor host so draw +
 * hand metadata stay in lockstep.
 */

export interface SvgAnimationExtLike {
	entryAnimation?: { type: string; duration: number; easing: string };
	exitAnimation?: { type: string; duration: number; easing: string };
	hand?: { enabled: boolean; style: string };
}

export interface SvgClipAnimTarget {
	entryAnimation?: { type: string; duration: number; easing: string };
	exitAnimation?: { type: string; duration: number; easing: string };
	hand?: { enabled: boolean; style: string };
}

export function applySvgAnimationExt(
	clip: SvgClipAnimTarget,
	sa: SvgAnimationExtLike | undefined,
): void {
	if (!sa) return;
	if (sa.entryAnimation) clip.entryAnimation = { ...sa.entryAnimation };
	if (sa.exitAnimation) clip.exitAnimation = { ...sa.exitAnimation };
	if (sa.hand) {
		clip.hand = {
			enabled: !!sa.hand.enabled,
			style: sa.hand.style || "realistic-hand",
		};
	}
}
