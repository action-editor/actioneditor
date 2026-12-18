/**
 * What a keyframe marker opens: the keyframe's value, easing and time, and a
 * Delete, in a small box next to the marker.
 *
 * Every change is one `updateClipKeyframes` call through `onChange`, so one
 * undo step, with the keyframe's id kept (a fade's `kf-entry-*` stays a fade).
 * The value reads and takes the Inspector's units (`../keyframe-properties`).
 *
 * It closes on Esc, on a press outside it (a typed value is committed first,
 * as when a field loses focus), and when its marker is gone (the track
 * collapsed, the keyframe deleted). Nothing else closes or blurs it: the
 * Inspector opening beside it at the same keyframe re-renders and scrolls, and
 * scrolling only moves the box with its marker.
 */

import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Trash2, X } from "lucide-react";
import { useTranslations } from "use-intl";
import {
	EASING_CATEGORIES,
	type Clip,
	type EasingType,
	type Keyframe,
} from "@actioneditor/core";
import { animatableProperty, formatEasingLabel } from "../keyframe-properties";
import {
	keyframePropertyColor,
	keyframePropertyLabel,
	placePopover,
	withKeyframeEasing,
	withKeyframeValue,
} from "./keyframe-rows";
import { KeyframeValueInput } from "./KeyframeValueInput";

/** What a marker carries as `data-keyframe-key`, so the popover can find it. */
export function keyframeAnchorKey(clipId: string, keyframeId: string): string {
	return `${clipId}:${keyframeId}`;
}

interface KeyframePopoverProps {
	clip: Clip;
	keyframe: Keyframe;
	/** Focus the value at once: a mouse click. A tap leaves the keyboard down. */
	autoFocus: boolean;
	onChange: (keyframes: Keyframe[]) => void;
	onDelete: () => void;
	onClose: () => void;
}

const stop = (e: React.SyntheticEvent) => e.stopPropagation();

export const KeyframePopover: React.FC<KeyframePopoverProps> = ({
	clip,
	keyframe,
	autoFocus,
	onChange,
	onDelete,
	onClose,
}) => {
	const t = useTranslations("timeline.keyframes");
	const tk = useTranslations("inspector.keyframeProperties");
	const popRef = useRef<HTMLDivElement | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const anchorKey = keyframeAnchorKey(clip.id, keyframe.id);

	const findAnchor = useCallback((): HTMLElement | null => {
		for (const el of document.querySelectorAll<HTMLElement>(
			"[data-keyframe-key]",
		)) {
			if (el.dataset.keyframeKey === anchorKey) return el;
		}
		return null;
	}, [anchorKey]);

	const place = useCallback(() => {
		const pop = popRef.current;
		if (!pop) return;
		const anchor = findAnchor();
		if (!anchor) {
			onCloseRef.current();
			return;
		}
		const rect = anchor.getBoundingClientRect();
		const at = placePopover(
			{ left: rect.left, top: rect.top, width: rect.width, height: rect.height },
			{ width: pop.offsetWidth, height: pop.offsetHeight },
			{ width: window.innerWidth, height: window.innerHeight },
		);
		pop.style.left = `${at.left}px`;
		pop.style.top = `${at.top}px`;
		pop.dataset.side = at.side;
		pop.style.visibility = "visible";
	}, [findAnchor]);

	// Any render (zoom, a new value, the clip moving) can move the marker.
	useLayoutEffect(() => {
		place();
	});

	useEffect(() => {
		let frame = 0;
		const schedule = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(place);
		};
		window.addEventListener("resize", schedule);
		window.addEventListener("scroll", schedule, true);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("resize", schedule);
			window.removeEventListener("scroll", schedule, true);
		};
	}, [place]);

	useEffect(() => {
		const onPointerDown = (e: PointerEvent) => {
			const pop = popRef.current;
			const target = e.target instanceof Node ? e.target : null;
			if (!pop || (target && pop.contains(target))) return;
			// Its own marker re-opens it on release; closing first would flash.
			if (target && findAnchor()?.contains(target)) return;
			const active = document.activeElement;
			if (active instanceof HTMLElement && pop.contains(active)) active.blur();
			onCloseRef.current();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onCloseRef.current();
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [findAnchor]);

	useEffect(() => {
		if (autoFocus) inputRef.current?.focus({ preventScroll: true });
	}, [autoFocus]);

	if (typeof document === "undefined") return null;

	const property = animatableProperty(keyframe.property);
	const label = tk.has(`labels.${keyframe.property}` as never)
		? tk(`labels.${keyframe.property}` as never)
		: keyframePropertyLabel(keyframe.property);
	const color = keyframePropertyColor(keyframe.property);
	const value = typeof keyframe.value === "number" ? keyframe.value : null;
	const easingListed = EASING_CATEGORIES.some((category) =>
		(category.easings as readonly string[]).includes(keyframe.easing),
	);

	return createPortal(
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: the dialog only stops pointer events reaching the timeline below; its value input and buttons take the keyboard, Escape closes it
		<div
			ref={popRef}
			role="dialog"
			aria-label={t("popoverLabel", { label })}
			data-keyframe-popover={anchorKey}
			// Portaled to <body>: `openreel-editor` brings the theme tokens.
			className="openreel-editor fixed z-(--layer-modal) w-56 rounded-lg border border-border bg-background-secondary p-2.5 text-text-primary shadow-xl"
			style={{ left: 0, top: 0, visibility: "hidden" }}
			onPointerDown={stop}
			onMouseDown={stop}
			onClick={stop}
			onDoubleClick={stop}
			onContextMenu={stop}
		>
			<div className="flex items-center gap-1.5">
				<span
					className="w-2 h-2 rounded-full shrink-0"
					style={{ backgroundColor: color }}
				/>
				{value !== null ? (
					<KeyframeValueInput
						property={property}
						value={value}
						onCommit={(next) =>
							onChange(withKeyframeValue(clip.keyframes, keyframe.id, next))
						}
						onCancel={onClose}
						ariaLabel={t("valueLabel", { label })}
						inputRef={inputRef}
						scrubLabel={label}
						scrubLabelClassName="flex-1 min-w-0 truncate text-11px font-semibold"
						className="w-20 shrink-0 rounded border border-border bg-background-tertiary px-1.5 py-1 text-right font-mono text-11px text-text-primary outline-none focus:border-primary"
					/>
				) : (
					<>
						<span className="flex-1 min-w-0 truncate text-11px font-semibold">
							{label}
						</span>
						<span className="shrink-0 truncate font-mono text-11px text-text-secondary">
							{String(keyframe.value)}
						</span>
					</>
				)}
				<button
					type="button"
					onClick={onClose}
					title={t("close")}
					aria-label={t("close")}
					className="shrink-0 rounded p-0.5 text-text-muted transition-colors hover:bg-background-elevated hover:text-text-primary"
				>
					<X size={12} />
				</button>
			</div>

			<label className="mt-2 flex items-center gap-2">
				<span className="shrink-0 text-10px text-text-muted">{t("easing")}</span>
				<select
					value={keyframe.easing}
					onChange={(e) =>
						onChange(
							withKeyframeEasing(
								clip.keyframes,
								keyframe.id,
								e.target.value as EasingType,
							),
						)
					}
					className="min-w-0 flex-1 rounded border border-border bg-background-tertiary px-1 py-1 text-11px text-text-primary outline-none focus:border-primary"
				>
					{!easingListed && (
						<option value={keyframe.easing}>
							{formatEasingLabel(keyframe.easing)}
						</option>
					)}
					{EASING_CATEGORIES.map((category) => (
						<optgroup key={category.name} label={category.name}>
							{category.easings.map((easing) => (
								<option key={easing} value={easing}>
									{formatEasingLabel(easing)}
								</option>
							))}
						</optgroup>
					))}
				</select>
			</label>

			<p className="mt-2 text-10px text-text-muted">
				{t("atTime", { time: (clip.startTime + keyframe.time).toFixed(2) })}
				<span className="text-text-muted/70">
					{" "}
					· {t("intoClip", { time: keyframe.time.toFixed(2) })}
				</span>
			</p>

			<button
				type="button"
				onClick={onDelete}
				className="mt-2 flex w-full items-center justify-center gap-1.5 rounded border border-red-8/30 bg-red-9/10 py-1 text-11px text-red-11 transition-colors hover:bg-red-10/20"
			>
				<Trash2 size={12} />
				{t("deleteKeyframe")}
			</button>
		</div>,
		document.body,
	);
};

export default KeyframePopover;
