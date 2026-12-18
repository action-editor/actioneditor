/**
 * A keyframe value field: the number in the units the Inspector shows, typed
 * or nudged, then committed once.
 *
 * Typing and the arrow keys (Shift ×10, Alt ×0.1) only change the draft; Enter
 * or leaving the field commits it, Esc drops it. Dragging the optional label
 * sideways scrubs the value and commits when it is let go. Each commit is one
 * `onCommit`, so one undo step, never one per keystroke.
 */

import type React from "react";
import { useTranslations } from "use-intl";
import { useCallback, useRef, useState } from "react";
import {
	type AnimatableProperty,
	formatDisplayValue,
	formatDisplayValueWithUnit,
	formatNumber,
	fromDisplayValue,
	nudgeDisplayValue,
	parseDisplayValue,
	toDisplayValue,
} from "../keyframe-properties";

interface KeyframeValueInputProps {
	property: AnimatableProperty | undefined;
	/** The stored value (opacity 0 to 1). */
	value: number;
	onCommit: (value: number) => void;
	/** Esc in the field, after the draft is dropped. */
	onCancel?: () => void;
	disabled?: boolean;
	ariaLabel: string;
	className?: string;
	inputRef?: React.MutableRefObject<HTMLInputElement | null>;
	/** A label that scrubs the value when dragged sideways. */
	scrubLabel?: React.ReactNode;
	scrubLabelClassName?: string;
}

/** Pixels of drag per step when scrubbing the label. */
const SCRUB_PIXELS_PER_STEP = 2;

export const KeyframeValueInput: React.FC<KeyframeValueInputProps> = ({
	property,
	value,
	onCommit,
	onCancel,
	disabled,
	ariaLabel,
	className,
	inputRef,
	scrubLabel,
	scrubLabelClassName,
}) => {
	const t = useTranslations("timeline.keyframes");
	const [draft, setDraftState] = useState<string | null>(null);
	const [focused, setFocused] = useState(false);
	const draftRef = useRef<string | null>(null);
	const cancelledRef = useRef(false);
	const ownRef = useRef<HTMLInputElement | null>(null);
	const scrubRef = useRef<{
		pointerId: number;
		startX: number;
		startShown: number;
		moved: boolean;
	} | null>(null);

	const setDraft = useCallback((next: string | null) => {
		draftRef.current = next;
		setDraftState(next);
	}, []);

	const commit = useCallback(() => {
		const text = draftRef.current;
		setDraft(null);
		if (text === null) return;
		if (text.trim() === formatDisplayValue(property, value)) return;
		const shown = parseDisplayValue(text);
		if (shown === null) return;
		const stored = fromDisplayValue(property, shown);
		if (Math.abs(stored - value) < 1e-9) return;
		onCommit(stored);
	}, [property, value, onCommit, setDraft]);

	const shownNow = (): number =>
		parseDisplayValue(draftRef.current ?? "") ?? toDisplayValue(property, value);

	const setRefs = (el: HTMLInputElement | null) => {
		ownRef.current = el;
		if (inputRef) inputRef.current = el;
	};

	const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Enter") {
			e.preventDefault();
			commit();
			return;
		}
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			// The blur this causes sees the flag and commits nothing.
			cancelledRef.current = true;
			setDraft(null);
			e.currentTarget.blur();
			onCancel?.();
			return;
		}
		if (e.key === "ArrowUp" || e.key === "ArrowDown") {
			e.preventDefault();
			const next = nudgeDisplayValue(
				property,
				shownNow(),
				e.key === "ArrowUp" ? 1 : -1,
				{ shift: e.shiftKey, alt: e.altKey },
			);
			setDraft(formatNumber(next));
		}
	};

	const handleScrubDown = (e: React.PointerEvent<HTMLSpanElement>) => {
		if (disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
		e.preventDefault();
		e.stopPropagation();
		e.currentTarget.setPointerCapture(e.pointerId);
		scrubRef.current = {
			pointerId: e.pointerId,
			startX: e.clientX,
			startShown: shownNow(),
			moved: false,
		};
	};

	const handleScrubMove = (e: React.PointerEvent<HTMLSpanElement>) => {
		const scrub = scrubRef.current;
		if (!scrub || scrub.pointerId !== e.pointerId) return;
		const dx = e.clientX - scrub.startX;
		if (!scrub.moved && Math.abs(dx) < 3) return;
		scrub.moved = true;
		const next = nudgeDisplayValue(
			property,
			scrub.startShown,
			Math.round(dx / SCRUB_PIXELS_PER_STEP),
			{ shift: e.shiftKey, alt: e.altKey },
		);
		setDraft(formatNumber(next));
	};

	const handleScrubUp = (e: React.PointerEvent<HTMLSpanElement>) => {
		const scrub = scrubRef.current;
		if (!scrub || scrub.pointerId !== e.pointerId) return;
		scrubRef.current = null;
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		if (scrub.moved) {
			commit();
		} else if (e.pointerType === "mouse") {
			// A plain click on the label goes to the field.
			ownRef.current?.focus({ preventScroll: true });
		}
	};

	const handleScrubCancel = () => {
		if (!scrubRef.current) return;
		scrubRef.current = null;
		setDraft(null);
	};

	const shownText =
		draft ??
		(focused
			? formatDisplayValue(property, value)
			: formatDisplayValueWithUnit(property, value));

	return (
		<>
			{scrubLabel !== undefined && (
				<span
					className={`${scrubLabelClassName ?? ""} ${
						disabled ? "" : "cursor-ew-resize"
					} select-none touch-none`}
					title={disabled ? undefined : t("dragSideways")}
					onPointerDown={handleScrubDown}
					onPointerMove={handleScrubMove}
					onPointerUp={handleScrubUp}
					onPointerCancel={handleScrubCancel}
				>
					{scrubLabel}
				</span>
			)}
			<input
				ref={setRefs}
				type="text"
				inputMode="decimal"
				aria-label={ariaLabel}
				disabled={disabled}
				value={shownText}
				onChange={(e) => setDraft(e.target.value)}
				onFocus={(e) => {
					setFocused(true);
					cancelledRef.current = false;
					if (draftRef.current === null) {
						setDraft(formatDisplayValue(property, value));
					}
					const input = e.currentTarget;
					const draftAtFocus = draftRef.current;
					// A frame late, so the click's mouseup does not undo it; typing
					// that got in before the frame keeps its characters.
					requestAnimationFrame(() => {
						if (draftRef.current === draftAtFocus) input.select();
					});
				}}
				onBlur={() => {
					setFocused(false);
					if (cancelledRef.current) {
						cancelledRef.current = false;
						setDraft(null);
						return;
					}
					commit();
				}}
				onKeyDown={handleKeyDown}
				onClick={(e) => e.stopPropagation()}
				onMouseDown={(e) => e.stopPropagation()}
				className={className}
			/>
		</>
	);
};

export default KeyframeValueInput;
