"use client";

import { useEffect, useRef, useState } from "react";

/** One minute of audio at the measured ~3× Salad rate. */
const CHUNK_MS = 20_000;

/**
 * Chunk label plus a bar that crawls forward on its own between server saves.
 * Polls update the chunk count; the width is animated locally.
 */
export function TranscribeChunkBar({
	done,
	total,
}: {
	done: number;
	total: number;
}) {
	const [pct, setPct] = useState(0);
	const anchor = useRef({ done, at: 0 });

	useEffect(() => {
		anchor.current = { done, at: performance.now() };
	}, [done]);

	useEffect(() => {
		if (total <= 0) return;
		let frame = 0;
		const tick = () => {
			const elapsed = performance.now() - anchor.current.at;
			const intoChunk = Math.min(0.92, elapsed / CHUNK_MS);
			const next = Math.min(99, ((anchor.current.done + intoChunk) / total) * 100);
			setPct(next);
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [total]);

	const showing = Math.min(total, Math.max(1, done + (done < total ? 1 : 0)));
	return (
		<div className="mt-1 w-full">
			<div className="mb-0.5 text-1 text-indigo-11">
				Chunk {showing} of {total}
			</div>
			<div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-a4">
				<div
					className="h-full rounded-full bg-indigo-9"
					style={{ width: `${pct}%` }}
				/>
			</div>
		</div>
	);
}
