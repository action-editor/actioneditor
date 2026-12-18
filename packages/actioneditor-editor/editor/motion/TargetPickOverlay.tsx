/**
 * Sits over the preview canvas. While the Motion graphics form is picking a
 * target it takes the press: drag a box, or click a spot, and Esc cancels. The
 * rest of the time it only outlines the box the form holds, and lets every
 * press through to the canvas.
 */

import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useGraphicsSelectionStore } from "./graphics-selection-store";
import { containRect, targetFromDrag } from "./panel-model";

type Point = { x: number; y: number };

export const TargetPickOverlay: React.FC<{ frameWidth: number; frameHeight: number }> = ({ frameWidth, frameHeight }) => {
	const t = useTranslations("graphicsCatalog.targetPick");
	const targetPick = useGraphicsSelectionStore((s) => s.targetPick);
	const outline = useGraphicsSelectionStore((s) => s.targetOutline);
	const cancelTargetPick = useGraphicsSelectionStore((s) => s.cancelTargetPick);
	const rootRef = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState({ w: 0, h: 0 });
	const [press, setPress] = useState<{ start: Point; end: Point } | null>(null);
	const picking = targetPick !== null;
	const shown = picking || outline !== null;

	useEffect(() => {
		const el = rootRef.current;
		if (!el || !shown) return;
		const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [shown]);

	useEffect(() => {
		if (!picking) {
			setPress(null);
			return;
		}
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			cancelTargetPick();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [picking, cancelTargetPick]);

	const frame = useMemo(() => containRect(size.w, size.h, frameWidth, frameHeight), [size, frameWidth, frameHeight]);

	if (!shown) return <div ref={rootRef} className="hidden" />;

	const pointIn = (e: React.PointerEvent): Point => {
		const rect = e.currentTarget.getBoundingClientRect();
		return { x: e.clientX - rect.left, y: e.clientY - rect.top };
	};
	const drawn = press
		? {
				left: Math.min(press.start.x, press.end.x),
				top: Math.min(press.start.y, press.end.y),
				width: Math.abs(press.end.x - press.start.x),
				height: Math.abs(press.end.y - press.start.y),
			}
		: outline
			? {
					left: frame.x + outline.x * frame.w,
					top: frame.y + outline.y * frame.h,
					width: outline.w * frame.w,
					height: outline.h * frame.h,
				}
			: null;

	return (
		<div
			ref={rootRef}
			data-target-pick-overlay={picking ? "picking" : "outline"}
			className={`absolute inset-0 z-(--layer-bar) ${picking ? "cursor-crosshair touch-none" : "pointer-events-none"}`}
			onPointerDown={
				picking
					? (e) => {
							e.preventDefault();
							e.currentTarget.setPointerCapture(e.pointerId);
							const at = pointIn(e);
							setPress({ start: at, end: at });
						}
					: undefined
			}
			onPointerMove={picking && press ? (e) => setPress({ start: press.start, end: pointIn(e) }) : undefined}
			onPointerUp={
				picking && press
					? (e) => {
							const box = targetFromDrag(press.start, pointIn(e), frame);
							setPress(null);
							targetPick?.(box);
						}
					: undefined
			}
			onPointerCancel={() => setPress(null)}
		>
			{drawn && <div className="absolute border-2 border-dashed border-primary bg-primary/15 pointer-events-none" style={drawn} />}
			{picking && !press && (
				<div className="absolute top-2 left-1/2 -translate-x-1/2 px-2 py-1 rounded bg-black/75 text-white text-10px whitespace-nowrap pointer-events-none">
					{t("hint")}
				</div>
			)}
		</div>
	);
};

export default TargetPickOverlay;
