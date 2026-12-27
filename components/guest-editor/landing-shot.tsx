/**
 * The screenshots in public/landing, each saved at two widths
 * (`<name>-<width>.webp`): the full one, and a smaller one that still covers
 * the space it is given on an ordinary screen, so neither is ever stretched.
 * The two a feature can show are crops of the editor that end where its own
 * panels or its window end, so no label is cut mid-word (the schedule: the
 * window's bottom right corner, with the status bar open on the upcoming
 * posts of a made-up account). Shown by the homepage's blocks
 * (components/pages/block-views.tsx).
 */
export const SHOTS = {
	editor: { width: 1600, height: 900, small: 1000 },
	"short-form": { width: 950, height: 663, small: 600 },
	schedule: { width: 852, height: 748, small: 600 },
} as const;

export type ShotName = keyof typeof SHOTS;

export function isShotName(value: string): value is ShotName {
	return Object.hasOwn(SHOTS, value);
}

/** One of the screenshots in public/landing, at the two widths saved there. */
export function Shot({ name, alt, wide = false }: { name: ShotName; alt: string; wide?: boolean }) {
	const { width, height, small } = SHOTS[name];
	return (
		// biome-ignore lint/performance/noImgElement: the files are already sized WebP and carry their own srcset
		<img
			className="ael-shot"
			src={`/landing/${name}-${width}.webp`}
			srcSet={`/landing/${name}-${small}.webp ${small}w, /landing/${name}-${width}.webp ${width}w`}
			sizes={wide ? "(min-width: 1100px) 984px, 100vw" : "(min-width: 900px) 520px, 100vw"}
			width={width}
			height={height}
			alt={alt}
			// Lazy even at the top: a browser that is not showing it (the page closed, or the hero's
			// picture on a wide screen) does not fetch it, and React preloads any image that is not lazy.
			loading="lazy"
			decoding="async"
		/>
	);
}
