"use client";

import { useEffect, useState } from "react";

/**
 * A video's own time, every painted frame while it plays and on every seek.
 * Timeupdate fires about four times a second, which makes a sliding box step.
 */
export function useVideoClock(video: HTMLVideoElement | null, active = true): number {
	const [time, setTime] = useState(0);
	useEffect(() => {
		if (!video || !active) return;
		let frame = 0;
		const read = () => setTime(video.currentTime);
		const loop = () => {
			read();
			frame = video.paused || video.ended ? 0 : requestAnimationFrame(loop);
		};
		const wake = () => {
			read();
			if (!frame && !video.paused) frame = requestAnimationFrame(loop);
		};
		const events = ["play", "pause", "seeking", "seeked", "timeupdate", "loadedmetadata"] as const;
		for (const name of events) video.addEventListener(name, wake);
		wake();
		return () => {
			for (const name of events) video.removeEventListener(name, wake);
			if (frame) cancelAnimationFrame(frame);
		};
	}, [video, active]);
	return time;
}
