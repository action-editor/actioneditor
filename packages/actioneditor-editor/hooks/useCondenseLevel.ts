import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useThemeStore } from "../stores/theme-store";

/**
 * How far a bar has to condense to fit its own width (or, for a column, its
 * height).
 *
 * Level 0 is the full bar; each level up is a tighter rendering the caller
 * defines (labels dropped, items moved into a "…" menu). The bar is measured,
 * not the window: the header and control bars run out of room depending on
 * which panels are open beside them, not only on the viewport.
 *
 * The element must let its content overflow rather than squeeze it (children
 * `shrink-0`, the element itself `overflow-hidden`), so `scrollWidth` says how
 * much room the current level needs. That width is remembered per level, which
 * is how a widening bar knows when it can step back down without first
 * rendering a level that does not fit.
 */
export function useCondenseLevel(
	ref: RefObject<HTMLElement | null>,
	maxLevel: number,
	axis: "x" | "y" = "x",
): number {
	const [level, setLevel] = useState(0);
	const levelRef = useRef(level);
	levelRef.current = level;
	/** `needed[n]` = width level n took when it last overflowed. */
	const needed = useRef<number[]>([]);

	// The Text size setting changes every width without a resize or a render
	// here: forget the widths measured at the old size and fit again from the
	// top (the check below steps back down before paint while it overflows).
	const textSize = useThemeStore((s) => s.textSize);
	const firstTextSize = useRef(textSize);
	useLayoutEffect(() => {
		if (firstTextSize.current === textSize) return;
		firstTextSize.current = textSize;
		needed.current = [];
		setLevel(0);
	}, [textSize]);

	// Content can outgrow the bar without a resize (a longer label, a progress
	// chip), so every render checks once more and steps up while it overflows.
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || level >= maxLevel) return;
		const { size, content } = measure(el, axis);
		if (content > size + 1) {
			needed.current[level] = content;
			setLevel(level + 1);
		}
	});

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			const { size, content } = measure(el, axis);
			const current = levelRef.current;
			let next = current;
			if (content > size + 1) {
				if (current < maxLevel) {
					needed.current[current] = content;
					next = current + 1;
				}
			} else {
				while (next > 0 && (needed.current[next - 1] ?? Number.POSITIVE_INFINITY) <= size) {
					next--;
				}
			}
			// Settle before paint, so a resize never shows one frame of clipped bar.
			if (next !== current) flushSync(() => setLevel(next));
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref, maxLevel, axis]);

	return Math.min(level, maxLevel);
}

function measure(el: HTMLElement, axis: "x" | "y") {
	return axis === "x"
		? { size: el.clientWidth, content: el.scrollWidth }
		: { size: el.clientHeight, content: el.scrollHeight };
}
