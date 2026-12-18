"use client";

import { useEffect, useRef } from "react";
import type { Project, VideoEngine } from "@actioneditor/core";

type SpeakTurn = {
	id: string;
	text: string;
	voiceId?: string | null;
	lookaheadSec?: number;
	status?: string;
};

/**
 * Wall-clock OpenReel compositor. Exposes window.__livestream for worker
 * control routes (seek / captions / speak / JPEG frames for libx264).
 */
export function LiveCompositor(props: {
	userId: string;
	pipelineId: string | null;
	templateId: string | null;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const playheadRef = useRef(0);
	const captionsRef = useRef<unknown>(null);
	const speakRef = useRef<SpeakTurn[]>([]);
	const projectRef = useRef<Project | null>(null);
	const engineRef = useRef<VideoEngine | null>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		canvas.width = 1920;
		canvas.height = 1080;
		const ctx = canvas.getContext("2d");
		let raf = 0;
		let last = performance.now();
		let stopped = false;

		const drawFallback = (t: number) => {
			if (!ctx) return;
			ctx.fillStyle = "#111";
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.fillStyle = "#eee";
			ctx.font = "48px sans-serif";
			ctx.fillText(`live ${t.toFixed(1)}s`, 80, 120);
			const cue = captionsRef.current;
			if (cue && typeof cue === "object" && "text" in (cue as object)) {
				ctx.fillText(String((cue as { text?: string }).text ?? ""), 80, 960);
			}
		};

		const tick = async (now: number) => {
			if (stopped) return;
			const dt = (now - last) / 1000;
			last = now;
			playheadRef.current += dt;
			const t = playheadRef.current;
			try {
				if (engineRef.current && projectRef.current) {
					const frame = await engineRef.current.renderFrame(projectRef.current, t);
					if (frame?.image && ctx) {
						ctx.drawImage(frame.image, 0, 0, canvas.width, canvas.height);
						if (typeof frame.image.close === "function") frame.image.close();
					} else drawFallback(t);
				} else {
					drawFallback(t);
				}
			} catch {
				drawFallback(t);
			}
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);

		window.__livestream = {
			seek(timeSec: number) {
				playheadRef.current = Math.max(0, Number(timeSec) || 0);
			},
			setCaptions(op: unknown) {
				captionsRef.current = op;
				return { ok: true, op };
			},
			getPlayhead() {
				return playheadRef.current;
			},
			speak(turn: SpeakTurn) {
				speakRef.current.push(turn);
				return turn;
			},
			speakQueue() {
				return speakRef.current.slice();
			},
			speakCancel(id?: string) {
				if (!id) {
					const n = speakRef.current.length;
					speakRef.current = [];
					return { cancelled: n };
				}
				const before = speakRef.current.length;
				speakRef.current = speakRef.current.filter((t) => t.id !== id);
				return { cancelled: before - speakRef.current.length };
			},
			frameJpeg() {
				return canvas.toDataURL("image/jpeg", 0.7).split(",")[1] ?? "";
			},
		};
		window.__livestreamReady = true;

		void (async () => {
			try {
				const { VideoEngine: Engine } = await import("@actioneditor/core");
				const engine = new Engine();
				await engine.initialize();
				engineRef.current = engine;
			} catch (e) {
				console.warn("[live] VideoEngine unavailable:", e);
			}
			if (props.templateId) {
				try {
					const res = await fetch(
						`/api/editor/shotstack-templates/${encodeURIComponent(props.templateId)}`,
					);
					if (res.ok) {
						const data = (await res.json()) as {
							edit?: Project;
							project?: Project;
						};
						projectRef.current = data.project ?? data.edit ?? null;
					}
				} catch (e) {
					console.warn("[live] template hydrate failed:", e);
				}
			}
		})();

		return () => {
			stopped = true;
			cancelAnimationFrame(raf);
			window.__livestreamReady = false;
		};
	}, [props.templateId]);

	return (
		<canvas
			ref={canvasRef}
			style={{ width: "100%", height: "100%", background: "#000", display: "block" }}
		/>
	);
}

declare global {
	interface Window {
		__livestream?: {
			seek: (timeSec: number) => void;
			setCaptions: (op: unknown) => unknown;
			getPlayhead: () => number;
			speak: (turn: SpeakTurn) => SpeakTurn;
			speakQueue: () => SpeakTurn[];
			speakCancel: (id?: string) => { cancelled: number };
			frameJpeg: () => string;
		};
		__livestreamReady?: boolean;
	}
}
