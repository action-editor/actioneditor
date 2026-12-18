import type { BezierPath, MaskPoint } from "@actioneditor/core";
import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useRef, useState } from "react";

/**
 * Freehand mask drawing surface.
 *
 * The parent positions this exactly over the visible video area, so a pointer
 * position maps to a mask coordinate by dividing through this element's own
 * bounding box. Mask paths are normalized 0-1 (the mask engine multiplies by its
 * own width/height), which also means the drawn path survives a canvas resize.
 */

/** Minimum normalized gap between samples, to avoid thousands of near-duplicates. */
const MIN_SAMPLE_DISTANCE = 0.008;
/** Hard cap so a slow drag can't produce an unbounded path. */
const MAX_POINTS = 300;
/** A closed area needs three points; fewer is a stray click, not a mask. */
const MIN_POINTS = 3;

export interface MaskDrawOverlayProps {
	onCommit: (path: BezierPath) => void;
	onCancel: () => void;
}

export const MaskDrawOverlay: React.FC<MaskDrawOverlayProps> = ({ onCommit, onCancel }) => {
	const t = useTranslations("editorDialogs.maskDrawOverlay");
	const rootRef = useRef<HTMLDivElement>(null);
	const [points, setPoints] = useState<MaskPoint[]>([]);
	const [isDrawing, setIsDrawing] = useState(false);

	// Read in pointer handlers without making them depend on the live array.
	const pointsRef = useRef(points);
	pointsRef.current = points;

	const toMaskPoint = useCallback((clientX: number, clientY: number): MaskPoint | null => {
		const rect = rootRef.current?.getBoundingClientRect();
		if (!rect || rect.width <= 0 || rect.height <= 0) return null;
		return {
			x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
			y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
		};
	}, []);

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (e.button !== 0) return;
			const point = toMaskPoint(e.clientX, e.clientY);
			if (!point) return;
			e.currentTarget.setPointerCapture(e.pointerId);
			setIsDrawing(true);
			setPoints([point]);
		},
		[toMaskPoint],
	);

	const handlePointerMove = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (!isDrawing) return;
			const point = toMaskPoint(e.clientX, e.clientY);
			if (!point) return;

			const current = pointsRef.current;
			const last = current[current.length - 1];
			if (last) {
				const dx = point.x - last.x;
				const dy = point.y - last.y;
				if (Math.sqrt(dx * dx + dy * dy) < MIN_SAMPLE_DISTANCE) return;
			}
			if (current.length >= MAX_POINTS) return;
			setPoints([...current, point]);
		},
		[isDrawing, toMaskPoint],
	);

	const handlePointerUp = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (!isDrawing) return;
			if (e.currentTarget.hasPointerCapture(e.pointerId)) {
				e.currentTarget.releasePointerCapture(e.pointerId);
			}
			setIsDrawing(false);

			const drawn = pointsRef.current;
			if (drawn.length < MIN_POINTS) {
				// Too small to be a mask — reset so the user can try again rather
				// than committing a degenerate path the engine won't render.
				setPoints([]);
				return;
			}
			onCommit({ points: drawn.map((p) => ({ x: p.x, y: p.y })), closed: true });
		},
		[isDrawing, onCommit],
	);

	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onCancel();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [onCancel]);

	const outline = points.map((p) => `${p.x},${p.y}`).join(" ");

	return (
		<div
			ref={rootRef}
			className="absolute inset-0 cursor-crosshair touch-none"
			onPointerDown={handlePointerDown}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerUp}
			onPointerCancel={handlePointerUp}
		>
			<svg
				className="absolute inset-0 w-full h-full pointer-events-none"
				viewBox="0 0 1 1"
				preserveAspectRatio="none"
			>
				{points.length > 1 && (
					// A polygon (rather than a polyline) previews the closed area that
					// will actually become the mask.
					<polygon
						points={outline}
						fill="var(--cyan-a5)"
						stroke="var(--cyan-9)"
						strokeWidth={2}
						strokeLinejoin="round"
						vectorEffect="non-scaling-stroke"
					/>
				)}
			</svg>

			{!isDrawing && points.length === 0 && (
				<div className="absolute inset-x-0 top-2 flex justify-center pointer-events-none">
					<span className="px-2 py-1 rounded bg-black/70 text-10px text-white">
						{t("hint")}
					</span>
				</div>
			)}
		</div>
	);
};

export default MaskDrawOverlay;
