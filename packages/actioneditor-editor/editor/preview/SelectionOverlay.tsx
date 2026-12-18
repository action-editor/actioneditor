"use client";

import { Move } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import { passedDragThreshold } from "../timeline/clip-pointer";
import {
	LOCK_BUTTON_HEIGHT_PX,
	selectionOverlayLayout,
} from "./selection-overlay-layout";
import type { HandlePosition } from "./types";

/**
 * The outline, handles, move badge and aspect lock over the clip selected in
 * the preview: a picture or video (`media`), a title (`text`), or a shape,
 * SVG, sticker or 3D scene (`shape`). The three were written out separately in
 * Preview.tsx at one size for every box; selection-overlay-layout.ts now sizes
 * them to the box on screen.
 *
 * They followed mouse events only, so a finger could not move or resize
 * anything in the preview. They follow pointer events now and are
 * `touch-action: none`, so a mouse, a pen and a finger all drag them.
 *
 * The box itself is a move target: a drag that starts on it moves the clip,
 * from the point the press began. A press that ends without moving is a tap
 * and is handed to the canvas's click (`onTap`), so it still selects whatever
 * is drawn there, as a click on the canvas did before the box took it.
 *
 * Each resize handle is a press area (`hit`) with the handle drawn inside it
 * (`mark`). With a mouse the two are the same; under a finger the press area
 * reaches further out from the box, while the drawing stays as it is.
 */

/** A press on the overlay: where it began and which pointer made it. */
export interface OverlayPress {
	clientX: number;
	clientY: number;
	pointerId: number;
}

export type SelectionOverlayTone = "media" | "text" | "shape";

const TONES: Record<
	SelectionOverlayTone,
	{ border: string; badge: string; handle: string; lockOn: string }
> = {
	media: {
		border: "border-primary",
		badge: "bg-primary/80 hover:bg-primary",
		handle: "border-primary group-hover/handle:bg-primary",
		lockOn: "bg-primary text-primary-foreground",
	},
	text: {
		border: "border-cyan-8",
		badge: "bg-cyan-9/80 hover:bg-cyan-10",
		handle: "border-cyan-8 group-hover/handle:bg-cyan-9",
		lockOn: "bg-cyan-9 text-white",
	},
	shape: {
		border: "border-green-8",
		badge: "bg-green-9/80 hover:bg-green-10",
		handle: "border-green-8 group-hover/handle:bg-green-9",
		lockOn: "bg-green-9 text-white",
	},
};

/** Corner handle side and edge tab length in pixels; a graphic's are larger. */
const SIZES: Record<SelectionOverlayTone, { corner: number; tab: number }> = {
	media: { corner: 16, tab: 24 },
	text: { corner: 16, tab: 24 },
	shape: { corner: 20, tab: 32 },
};

const CURSOR: Record<HandlePosition, string> = {
	nw: "cursor-nw-resize",
	n: "cursor-n-resize",
	ne: "cursor-ne-resize",
	e: "cursor-e-resize",
	se: "cursor-se-resize",
	s: "cursor-s-resize",
	sw: "cursor-sw-resize",
	w: "cursor-w-resize",
};

/** A press with the main button (a finger or a pen counts) by the first pointer. */
function isMainPress(e: React.PointerEvent): boolean {
	return e.button === 0 && e.isPrimary;
}

function pressOf(e: React.PointerEvent): OverlayPress {
	return { clientX: e.clientX, clientY: e.clientY, pointerId: e.pointerId };
}

/**
 * The mouse event a press on a handle or the badge also sends: as before, it
 * starts no text selection and goes no further.
 */
function stopMouseDown(e: React.MouseEvent) {
	e.stopPropagation();
	e.preventDefault();
}

export function SelectionOverlay({
	tone,
	bounds,
	frameHeight,
	moveTitle,
	lockAspectRatio,
	onToggleLock,
	onMoveStart,
	onResizeStart,
	onTap,
}: {
	tone: SelectionOverlayTone;
	/** The box, in pixels within the preview frame. */
	bounds: { x: number; y: number; width: number; height: number };
	/** The preview frame's height: it cuts off anything drawn past it. */
	frameHeight: number;
	moveTitle: string;
	lockAspectRatio: boolean;
	onToggleLock: () => void;
	onMoveStart: (press: OverlayPress) => void;
	onResizeStart: (press: OverlayPress, handle: HandlePosition) => void;
	/** A press on the box that ended without moving, at the release point. */
	onTap: (point: { clientX: number; clientY: number }) => void;
}) {
	const coarse = useCoarsePointer();
	const layout = selectionOverlayLayout({
		box: bounds,
		frameHeight,
		handlePx: SIZES[tone].corner,
		tabPx: SIZES[tone].tab,
		coarse,
	});
	const colors = TONES[tone];

	// A press on the box, until it moves far enough to be a drag or ends.
	const [press, setPress] = useState<{
		pointerId: number;
		pointerType: string;
		x: number;
		y: number;
	} | null>(null);
	const draggedRef = useRef(false);

	useEffect(() => {
		if (!press) return;
		const handleMove = (ev: PointerEvent) => {
			if (ev.pointerId !== press.pointerId || draggedRef.current) return;
			const now = { x: ev.clientX, y: ev.clientY };
			if (!passedDragThreshold(press, now, press.pointerType)) return;
			draggedRef.current = true;
			// From where the press began, so the clip does not jump by the
			// threshold; the preview follows the pointer from here.
			onMoveStart({
				clientX: press.x,
				clientY: press.y,
				pointerId: press.pointerId,
			});
		};
		const handleEnd = (ev: PointerEvent) => {
			if (ev.pointerId !== press.pointerId) return;
			if (!draggedRef.current && ev.type === "pointerup") {
				onTap({ clientX: ev.clientX, clientY: ev.clientY });
			}
			setPress(null);
		};
		window.addEventListener("pointermove", handleMove);
		window.addEventListener("pointerup", handleEnd);
		window.addEventListener("pointercancel", handleEnd);
		return () => {
			window.removeEventListener("pointermove", handleMove);
			window.removeEventListener("pointerup", handleEnd);
			window.removeEventListener("pointercancel", handleEnd);
		};
	}, [press, onMoveStart, onTap]);

	const handleBoxPointerDown = (e: React.PointerEvent) => {
		if (!isMainPress(e)) return;
		draggedRef.current = false;
		setPress({
			pointerId: e.pointerId,
			pointerType: e.pointerType,
			x: e.clientX,
			y: e.clientY,
		});
	};

	return (
		<div
			className="absolute pointer-events-none"
			data-selection-overlay={tone}
			data-layout={layout.compact ? "compact" : "full"}
			style={{
				left: bounds.x,
				top: bounds.y,
				width: bounds.width,
				height: bounds.height,
			}}
		>
			{/* The box: drag it to move the clip; a tap selects as the canvas does.
			    Its mouse press is left alone, as a press on the canvas was. */}
			<div
				className="absolute inset-0 pointer-events-auto cursor-move touch-none select-none"
				onPointerDown={handleBoxPointerDown}
			/>

			{/* Selection border */}
			<div
				className={`absolute inset-0 border-2 ${colors.border} pointer-events-none`}
			/>

			{/* Move handle (center), on a box big enough to show past it */}
			{layout.showMoveBadge ? (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag that moves the clip on the preview canvas; the keyboard sets the same position with the inspector's Position fields
				<div
					className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-8 h-8 ${colors.badge} rounded-full flex items-center justify-center cursor-move pointer-events-auto touch-none transition-colors`}
					onPointerDown={(e) => {
						if (isMainPress(e)) onMoveStart(pressOf(e));
					}}
					onMouseDown={stopMouseDown}
					title={moveTitle}
				>
					<Move size={14} className="text-white" />
				</div>
			) : null}

			{/* Aspect ratio lock toggle, above or below the box and never on it */}
			{layout.lockTop !== null ? (
				<button
					type="button"
					className={`absolute left-1/2 -translate-x-1/2 flex items-center px-2 text-10px leading-none whitespace-nowrap rounded pointer-events-auto transition-colors ${
						lockAspectRatio
							? colors.lockOn
							: "bg-background-tertiary text-text-secondary border border-border hover:bg-background-elevated"
					}`}
					style={{ top: layout.lockTop, height: LOCK_BUTTON_HEIGHT_PX }}
					onClick={onToggleLock}
					title={lockAspectRatio ? "Unlock aspect ratio" : "Lock aspect ratio"}
				>
					{lockAspectRatio ? "🔒 Locked" : "🔓 Free"}
				</button>
			) : null}

			{/* Resize handles. A large box has them on its corners and edges. A
			    small box has its corners outside it, and slim bars outside each
			    side long enough to hold one, so one side still stretches alone. */}
			{layout.handles.map(({ handle, hit, mark, shape }) => (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag of a resize handle on the preview canvas; the keyboard sets the same size with the inspector's Scale fields
				<div
					key={handle}
					data-handle={handle}
					className={`absolute group/handle ${CURSOR[handle]} pointer-events-auto touch-none`}
					style={{
						left: hit.left,
						top: hit.top,
						width: hit.width,
						height: hit.height,
					}}
					onPointerDown={(e) => {
						if (isMainPress(e)) onResizeStart(pressOf(e), handle);
					}}
					onMouseDown={stopMouseDown}
				>
					<div
						className={`absolute bg-gray-1 ${
							shape === "bar" ? "border rounded-full" : "border-2 rounded-sm"
						} ${colors.handle} group-hover/handle:border-white transition-colors`}
						style={{
							left: mark.left - hit.left,
							top: mark.top - hit.top,
							width: mark.width,
							height: mark.height,
						}}
					/>
				</div>
			))}
		</div>
	);
}
