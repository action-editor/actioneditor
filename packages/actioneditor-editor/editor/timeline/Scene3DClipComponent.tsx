import React, { useEffect, useRef, useState } from "react";
import { Box, Boxes, User } from "lucide-react";
import { useTranslations } from "use-intl";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@actioneditor/ui";
import { ClipMoveMenuItems } from "./ClipMoveMenu";
import { useTimelineReadOnly } from "./read-only";
import { useClipKeyboard } from "./use-clip-keyboard";
import type { Object3DClip, SceneClip } from "@actioneditor/core";
import { calculateSnap } from "./utils";
import { clipTouchAction, pressCanDrag } from "./clip-pointer";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";

export type Scene3DTimelineClip =
	| { kind: "scene"; clip: SceneClip }
	| { kind: "object"; clip: Object3DClip };

interface Scene3DClipComponentProps {
	entry: Scene3DTimelineClip;
	pixelsPerSecond: number;
	isSelected: boolean;
	onSelect: (clipId: string, addToSelection: boolean) => void;
	/** The track the clip is drawn on, for keyboard movement between clips. */
	trackId: string;
}

function describe(
	entry: Scene3DTimelineClip,
	t: (key: "scene3d" | "pickAScene" | "presenter" | "model") => string,
): {
	label: string;
	Icon: typeof Box;
	color: string;
	/** Set when the clip is authored but cannot render, so the lane can say why. */
	warning?: string;
} {
	if (entry.kind === "scene") {
		return { label: entry.clip.name ?? t("scene3d"), Icon: Box, color: "cyan" };
	}

	const { source, sceneId, name } = entry.clip;
	// A dangling sceneId is not an error — deleting a scene leaves its objects
	// intact so the work is recoverable — but nothing draws until it is rebound.
	const warning = sceneId ? undefined : t("pickAScene");

	if (source.kind === "primitive") {
		return {
			label: name ?? source.primitive,
			Icon: Boxes,
			color: "teal",
			warning,
		};
	}
	if (source.kind === "avatar") {
		return { label: name ?? t("presenter"), Icon: User, color: "fuchsia", warning };
	}
	return { label: name ?? t("model"), Icon: Boxes, color: "teal", warning };
}

/**
 * Timeline block for a scene or object clip.
 *
 * These live in `SceneEngine` rather than `track.clips`, the same side-band
 * arrangement text and graphics use, so they need their own lane block instead
 * of riding on `ClipComponent`.
 */
export const Scene3DClipComponent: React.FC<Scene3DClipComponentProps> = ({
	entry,
	pixelsPerSecond,
	isSelected,
	onSelect,
	trackId,
}) => {
	const t = useTranslations("timeline.clip");
	const clip = entry.clip;
	const clipRef = useRef<HTMLDivElement>(null);
	const [isDragging, setIsDragging] = useState(false);
	const [dragOffset, setDragOffset] = useState(0);
	const [trimEdge, setTrimEdge] = useState<"left" | "right" | null>(null);
	const { snapSettings } = useUIStore();
	const { playheadPosition } = useTimelineStore();
	const updateSceneClip = useProjectStore((state) => state.updateSceneClip);
	const updateObject3DClip = useProjectStore((state) => state.updateObject3DClip);

	const trimStartRef = useRef({
		mouseX: 0,
		startTime: clip.startTime,
		duration: clip.duration,
	});

	const apply = (updates: { startTime?: number; duration?: number }) => {
		if (entry.kind === "scene") updateSceneClip(clip.id, updates);
		else updateObject3DClip(clip.id, updates);
	};

	// Pointer events, so a finger drags a 3D clip as a mouse does
	// (timeline/clip-pointer.ts); only the pointer that pressed is followed.
	const pointerIdRef = useRef(-1);

	useEffect(() => {
		if (!isDragging) return;

		const dragPointerId = pointerIdRef.current;
		const handlePointerMove = (event: PointerEvent) => {
			if (event.pointerId !== dragPointerId) return;
			const lane = clipRef.current?.parentElement;
			if (!lane) return;
			const rect = lane.getBoundingClientRect();
			const rawTime = Math.max(
				0,
				(event.clientX - rect.left - dragOffset) / pixelsPerSecond,
			);
			const tracks = useProjectStore.getState().project.timeline.tracks;
			const snap = calculateSnap(
				rawTime,
				clip.id,
				tracks,
				playheadPosition,
				{ ...snapSettings, snapToPlayhead: false },
				pixelsPerSecond,
				clip.duration,
			);
			apply({ startTime: snap.time });
		};

		const handlePointerUp = (event: PointerEvent) => {
			if (event.pointerId === dragPointerId) setIsDragging(false);
		};
		window.addEventListener("pointermove", handlePointerMove);
		window.addEventListener("pointerup", handlePointerUp);
		window.addEventListener("pointercancel", handlePointerUp);
		return () => {
			window.removeEventListener("pointermove", handlePointerMove);
			window.removeEventListener("pointerup", handlePointerUp);
			window.removeEventListener("pointercancel", handlePointerUp);
		};
	}, [isDragging, dragOffset, pixelsPerSecond, clip.id, clip.duration, snapSettings, playheadPosition]);

	useEffect(() => {
		if (!trimEdge) return;

		const trimPointerId = pointerIdRef.current;
		const handlePointerMove = (event: PointerEvent) => {
			if (event.pointerId !== trimPointerId) return;
			const deltaTime =
				(event.clientX - trimStartRef.current.mouseX) / pixelsPerSecond;
			const { startTime, duration } = trimStartRef.current;

			if (trimEdge === "left") {
				const newStart = Math.min(
					Math.max(0, startTime + deltaTime),
					startTime + duration - 0.1,
				);
				apply({
					startTime: newStart,
					duration: startTime + duration - newStart,
				});
			} else {
				apply({ duration: Math.max(0.1, duration + deltaTime) });
			}
		};

		const handlePointerUp = (event: PointerEvent) => {
			if (event.pointerId !== trimPointerId) return;
			setTrimEdge(null);
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
		};

		window.addEventListener("pointermove", handlePointerMove);
		window.addEventListener("pointerup", handlePointerUp);
		window.addEventListener("pointercancel", handlePointerUp);
		return () => {
			window.removeEventListener("pointermove", handlePointerMove);
			window.removeEventListener("pointerup", handlePointerUp);
			window.removeEventListener("pointercancel", handlePointerUp);
		};
	}, [trimEdge, pixelsPerSecond, clip.id]);

	const startTrim = (event: React.PointerEvent, edge: "left" | "right") => {
		if (!pressCanDrag(event, { selected: isSelected })) return;
		event.stopPropagation();
		event.preventDefault();
		pointerIdRef.current = event.pointerId;
		setTrimEdge(edge);
		trimStartRef.current = {
			mouseX: event.clientX,
			startTime: clip.startTime,
			duration: clip.duration,
		};
		document.body.style.cursor = "ew-resize";
		document.body.style.userSelect = "none";
	};

	const { label, Icon, color, warning } = describe(entry, t);
	const { clipProps, focusClass, handleProps, handleClass } = useClipKeyboard({
		clipId: clip.id,
		trackId,
		startTime: clip.startTime,
		duration: clip.duration,
		kind: "scene3d",
		name: warning ? `${label}, ${warning}` : label,
		isSelected,
		onSelect,
		onMove: (time) => apply({ startTime: time }),
		onTrim: (edge, time) =>
			apply(
				edge === "left"
					? { startTime: time, duration: clip.startTime + clip.duration - time }
					: { duration: time - clip.startTime },
			),
	});
	const left = clip.startTime * pixelsPerSecond;
	const width = Math.max(clip.duration * pixelsPerSecond, 40);
	const readOnly = useTimelineReadOnly((s) => s.readOnly);

	const block = (
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: pointer select/drag of a 3D clip; its role, Tab stop and keys (arrows, Enter selects, Alt+arrows move) come from useClipKeyboard via clipProps
		<div
			{...clipProps}
			ref={clipRef}
			onClick={(event) => {
				if (event.button !== 0 || trimEdge || isDragging) return;
				event.stopPropagation();
				onSelect(clip.id, event.shiftKey || event.metaKey);
			}}
			onPointerDown={(event) => {
				if (trimEdge || !pressCanDrag(event, { selected: isSelected })) return;
				event.stopPropagation();
				const rect = clipRef.current?.getBoundingClientRect();
				if (!rect) return;
				pointerIdRef.current = event.pointerId;
				setDragOffset(event.clientX - rect.left);
				setIsDragging(true);
			}}
			// The mouse event a press also sends must not reach the lanes, where
			// it would start a box selection.
			onMouseDown={(event) => {
				if (event.button === 0) event.stopPropagation();
			}}
			data-timeline-clip={clip.id}
			className={`absolute top-1 bottom-1 rounded-lg overflow-hidden cursor-grab group border bg-${color}-500/20 ${focusClass} ${
				isDragging ? "cursor-grabbing opacity-75" : ""
			} ${
				isSelected
					? `ring-2 ring-${color}-400 border-${color}-400 z-10`
					: `border-${color}-500/30 hover:border-${color}-500/60 hover:brightness-110`
			}`}
			style={{
				transform: `translateX(${left}px)`,
				width: `${width}px`,
				touchAction: clipTouchAction(isSelected),
			}}
		>
			<div
				{...handleProps("left")}
				className={`absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-${color}-400/50 z-20 opacity-0 group-hover:opacity-100 transition-opacity ${handleClass}`}
				onPointerDown={(event) => startTrim(event, "left")}
				title={t("dragTrimStart")}
			/>
			<div
				{...handleProps("right")}
				className={`absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-${color}-400/50 z-20 opacity-0 group-hover:opacity-100 transition-opacity ${handleClass}`}
				onPointerDown={(event) => startTrim(event, "right")}
				title={t("dragTrimEnd")}
			/>
			<div className="w-full h-full flex items-center gap-1 px-3">
				<Icon size={12} className={`text-${color}-400 flex-shrink-0`} />
				<span className={`text-10px font-medium text-${color}-200 truncate`}>
					{label}
				</span>
				{warning && (
					<span className="text-10px font-medium text-amber-11 truncate">
						{warning}
					</span>
				)}
			</div>
		</div>
	);

	// A menu, so the clip can be put at a typed time (WCAG 2.5.7): Shift+F10 or
	// a right click, then Move to time…. A read-only timeline has none.
	if (readOnly) return block;
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{block}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-ui-160">
				<ClipMoveMenuItems
					clipId={clip.id}
					name={label}
					startTime={clip.startTime}
					separator="none"
					move={(time) => apply({ startTime: Math.max(0, time) })}
				/>
			</ContextMenuContent>
		</ContextMenu>
	);
};
