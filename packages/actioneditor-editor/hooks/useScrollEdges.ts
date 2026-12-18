import { type RefObject, useEffect, useState } from "react";

export type ScrollEdges = {
	/** Content is hidden before the start (left or top). */
	before: boolean;
	/** Content is hidden past the end (right or bottom). */
	after: boolean;
};

/**
 * Which ends of a scroll area have content scrolled out of view, so the area
 * can draw arrows or a fade there. Overlay scrollbars are thin or invisible,
 * and without a hint the hidden items look like they do not exist.
 */
export function useScrollEdges(
	ref: RefObject<HTMLElement | null>,
	axis: "x" | "y",
): ScrollEdges {
	const [edges, setEdges] = useState<ScrollEdges>({
		before: false,
		after: false,
	});

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const update = () => {
			const pos = axis === "x" ? el.scrollLeft : el.scrollTop;
			const max =
				axis === "x"
					? el.scrollWidth - el.clientWidth
					: el.scrollHeight - el.clientHeight;
			const before = pos > 1;
			const after = pos < max - 1;
			setEdges((prev) =>
				prev.before === before && prev.after === after
					? prev
					: { before, after },
			);
		};
		update();
		el.addEventListener("scroll", update, { passive: true });
		const resize =
			typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
		resize?.observe(el);
		// Items added or removed change the scroll size without resizing the area.
		const mutation =
			typeof MutationObserver === "undefined"
				? null
				: new MutationObserver(update);
		mutation?.observe(el, { childList: true, subtree: true });
		return () => {
			el.removeEventListener("scroll", update);
			resize?.disconnect();
			mutation?.disconnect();
		};
	}, [ref, axis]);

	return edges;
}

/** Scroll an area by most of its visible size, towards one end. */
export function scrollAreaBy(
	el: HTMLElement | null,
	axis: "x" | "y",
	direction: -1 | 1,
): void {
	if (!el) return;
	const page = (axis === "x" ? el.clientWidth : el.clientHeight) * 0.8;
	el.scrollBy({
		[axis === "x" ? "left" : "top"]: direction * Math.max(page, 40),
		behavior: "smooth",
	});
}
