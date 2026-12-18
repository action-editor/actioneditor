"use client";

import React, { useEffect, useRef } from "react";
import type { DetectedObject } from "@actioneditor/core/ai/object-detector-provider";
import { themeColor } from "./theme-color";

/**
 * Live COCO boxes on the open source preview <video>. ~4 fps. Disposed when
 * the dialog closes — not used during export.
 */
export function SourceObjectOverlay({
	video,
	active,
}: {
	video: HTMLVideoElement | null;
	active: boolean;
}) {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);

	useEffect(() => {
		if (!active || !video) return;
		let cancelled = false;
		let detector: {
			detectForVideo: (v: HTMLVideoElement, t: number) => DetectedObject[];
			dispose: () => void;
		} | null = null;
		let timer: number | null = null;

		const draw = (dets: DetectedObject[]) => {
			const canvas = canvasRef.current;
			if (!canvas || !video) return;
			const w = video.clientWidth;
			const h = video.clientHeight;
			if (w < 8 || h < 8) return;
			if (canvas.width !== w) canvas.width = w;
			if (canvas.height !== h) canvas.height = h;
			canvas.style.width = `${w}px`;
			canvas.style.height = `${h}px`;
			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			ctx.clearRect(0, 0, w, h);
			const sx = w / Math.max(1, video.videoWidth);
			const sy = h / Math.max(1, video.videoHeight);
			ctx.strokeStyle = themeColor(canvas, "--blue-9");
			const labelBack = themeColor(canvas, "--overlay-label");
			const labelText = themeColor(canvas, "--on-solid");
			ctx.lineWidth = 2;
			ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
			for (const d of dets) {
				const x = d.x * sx;
				const y = d.y * sy;
				const bw = d.width * sx;
				const bh = d.height * sy;
				ctx.strokeRect(x, y, bw, bh);
				const label = `${d.label} ${Math.round(d.score * 100)}%`;
				const tw = ctx.measureText(label).width + 8;
				ctx.fillStyle = labelBack;
				ctx.fillRect(x, Math.max(0, y - 16), tw, 16);
				ctx.fillStyle = labelText;
				ctx.fillText(label, x + 4, Math.max(12, y - 4));
			}
		};

		void (async () => {
			try {
				const { createObjectDetector } = await import(
					"@actioneditor/core/ai/object-detector-provider"
				);
				if (cancelled) return;
				detector = await createObjectDetector();
				const tick = () => {
					if (cancelled || !detector || !video) return;
					if (!video.paused || video.currentTime > 0) {
						try {
							draw(detector.detectForVideo(video, performance.now()));
						} catch {
							/* decoder not ready */
						}
					}
					timer = window.setTimeout(tick, 250);
				};
				tick();
			} catch {
				/* overlay is optional */
			}
		})();

		return () => {
			cancelled = true;
			if (timer != null) window.clearTimeout(timer);
			detector?.dispose();
		};
	}, [active, video]);

	if (!active) return null;
	return (
		<canvas
			ref={canvasRef}
			className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 pointer-events-none rounded-md"
			aria-hidden
		/>
	);
}
