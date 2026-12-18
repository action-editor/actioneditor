/**
 * The strip the time ruler scrolls in, as the playhead's slider:
 * a
 * Tab stop named "Playhead" whose value is the time, where Left and Right
 * step by a frame (a second with Shift) and Home and End go to the start and
 * the end.
 *
 * The strip holds still while the ruler moves under it, so its focus ring is
 * whole at any scroll. A click on the ruler never focuses it (the ruler stops
 * the mouse's default), so the pointer path is unchanged.
 */
import { useRef } from "react";
import { nudged, spokenTime } from "./clip-nav";

interface PlayheadSliderProps {
	/** The slider's name. */
	label: string;
	/** Where the playhead is, in seconds. */
	position: number;
	/** The end of the last clip: what End goes to. */
	end: number;
	playing: boolean;
	/** Seek from a key; the timeline also scrolls the playhead into view. */
	onSeek: (time: number) => void;
	children: React.ReactNode;
}

const CLASS = "flex-1 overflow-hidden relative";

export function PlayheadSlider({ label, position, end, playing, onSeek, children }: PlayheadSliderProps) {
	// A slider that changes thirty times a second is read aloud without end.
	// While playing it keeps the time playback started at; it reads the new
	// time when playback stops.
	const shown = useRef(position);
	if (!playing) shown.current = position;
	const value = shown.current;
	return (
		// biome-ignore lint/a11y/useSemanticElements: an <input type="range"> cannot hold the ruler.
		<div
			className={`${CLASS} focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text-primary`}
			role="slider"
			tabIndex={0}
			aria-label={label}
			aria-orientation="horizontal"
			aria-valuemin={0}
			aria-valuemax={Math.round(Math.max(end, value) * 100) / 100}
			aria-valuenow={Math.round(value * 100) / 100}
			aria-valuetext={spokenTime(value)}
			data-clip-keys="playhead"
			data-playhead-slider
			onKeyDown={(e) => {
				if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey) return;
				let to: number | null = null;
				if (e.key === "ArrowLeft" || e.key === "ArrowRight") to = nudged(position, e.key, e.shiftKey);
				else if (e.key === "Home" && !e.shiftKey) to = 0;
				else if (e.key === "End" && !e.shiftKey) to = end;
				if (to === null) return;
				e.preventDefault();
				e.stopPropagation();
				onSeek(to);
			}}
		>
			{children}
		</div>
	);
}
