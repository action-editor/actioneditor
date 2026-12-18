/**
 * The scrolling area that holds the track lanes, a landmark named "Timeline":
 * F6
 * and Shift+F6 move the focus to it from anywhere in the editor, landing on
 * the clip that is the timeline's Tab stop, or on the area itself when the
 * timeline has no clips.
 */
import { useCallback, useEffect, useState } from "react";
import { useLandmark } from "react-aria";
import { focusClip, useClipFocus } from "./clip-focus";

type RegionProps = Omit<React.ComponentProps<"div">, "ref" | "role" | "tabIndex"> & {
	ref: React.RefObject<HTMLDivElement | null>;
	/** The landmark's name. */
	label: string;
};

export function TracksRegion({ label, ref, onBlur, ...rest }: RegionProps) {
	// The area takes the focus itself only when there is no clip to give it to.
	const [selfFocus, setSelfFocus] = useState(false);
	const focus = useCallback(() => {
		if (!focusClip(ref.current, useClipFocus.getState().roverId)) setSelfFocus(true);
	}, [ref]);
	const { landmarkProps } = useLandmark({ role: "region", "aria-label": label, focus }, ref);
	useEffect(() => {
		if (selfFocus) ref.current?.focus();
	}, [selfFocus, ref]);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: role=region and its F6 focus come from useLandmark's landmarkProps; onBlur only resets the self-focus
		<div
			{...rest}
			{...landmarkProps}
			ref={ref}
			tabIndex={selfFocus ? -1 : undefined}
			onBlur={(e) => {
				if (e.target === e.currentTarget) setSelfFocus(false);
				onBlur?.(e);
			}}
		/>
	);
}
