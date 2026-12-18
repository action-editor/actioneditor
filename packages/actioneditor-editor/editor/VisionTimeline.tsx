"use client";

import { Minus, Plus, Rewind, FastForward } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	buildChapters,
	clampView,
	formatClock,
	laneBuckets,
	parseTimeInput,
	type VisionOverview,
} from "@/lib/source/vision/details-shape";
import { useThemeStore } from "../stores/theme-store";
import { themeColor } from "./theme-color";

/** The selection and highlights on this file's clock. */
export type TimelineSpan = {
	t0: number;
	t1: number;
	/** What most of the file is: drawn under the rest, so a place in it still shows. */
	standing?: boolean;
};

const LANE_HEIGHT = 12;
const LANE_GAP = 3;
const LANES = ["faces", "objects", "text", "captions", "chapters"] as const;
const CANVAS_HEIGHT = LANES.length * (LANE_HEIGHT + LANE_GAP) - LANE_GAP;
const HANDLE_PX = 6;
const CLICK_SLOP_PX = 4;
const ZOOM_STEP = 1.5;

/**
 * The lanes' colours, read from the theme where the canvas sits: one hue per
 * kind of mark, the accent for chapters and amber for highlights and the
 * selection (alpha steps, so the lane shows through).
 */
function laneColors(canvas: HTMLCanvasElement) {
	return {
		track: themeColor(canvas, "--gray-a4"),
		faces: themeColor(canvas, "--orange-9"),
		objects: themeColor(canvas, "--teal-9"),
		text: themeColor(canvas, "--pink-9"),
		captions: themeColor(canvas, "--accent-9"),
		chapterA: themeColor(canvas, "--accent-a7"),
		chapterB: themeColor(canvas, "--accent-a5"),
		highlight: themeColor(canvas, "--amber-a6"),
		standing: themeColor(canvas, "--amber-a3"),
		selection: themeColor(canvas, "--amber-a8"),
		handle: themeColor(canvas, "--amber-9"),
	};
}

/** The playhead is the theme's strongest text colour, so it shows on the light and the dark panel. */
function playheadColor(canvas: HTMLCanvasElement): string {
	return themeColor(canvas, "--gray-12");
}

type DragMode =
	| { kind: "pending"; startX: number; startView: { from: number; to: number } }
	| { kind: "pan"; startX: number; startView: { from: number; to: number } }
	| { kind: "draw"; anchor: number }
	| { kind: "handle"; edge: "start" | "end" };

/**
 * The file as lanes of what was saved. Click seeks, drag pans, the wheel or the
 * buttons zoom, and shift-drag draws a selection. A selection's edges can be
 * dragged. The view follows the playhead until the user pans it away.
 */
export function VisionTimeline({
	overview,
	timeSec,
	onSeek,
	selection,
	onSelectionChange,
	highlights,
	mediaDurationSec,
}: {
	overview: VisionOverview;
	/** The player's own length, for a file nothing has measured yet (not indexed, no transcript). */
	mediaDurationSec?: number | null;
	timeSec: number;
	onSeek: (sec: number) => void;
	selection: TimelineSpan | null;
	onSelectionChange: (span: TimelineSpan | null) => void;
	highlights: readonly TimelineSpan[];
}) {
	const t = useTranslations("editorPanelsB.visionTimeline");
	const duration = Math.max(overview.durationSec > 0 ? overview.durationSec : (mediaDurationSec ?? 0), 1);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const isDark = useThemeStore((s) => s.isDark);
	const wrapRef = useRef<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(0);
	const [span, setSpan] = useState(duration);
	const [center, setCenter] = useState(duration / 2);
	const [follow, setFollow] = useState(true);
	const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
	const [clockDraft, setClockDraft] = useState<string | null>(null);
	const [clockInvalid, setClockInvalid] = useState(false);
	const drag = useRef<DragMode | null>(null);

	useEffect(() => {
		setSpan(duration);
		setCenter(duration / 2);
		setFollow(true);
	}, [duration]);

	useEffect(() => {
		const el = wrapRef.current;
		if (!el) return;
		const observer = new ResizeObserver((entries) => {
			setWidth(Math.round(entries[0]?.contentRect.width ?? 0));
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const view = useMemo(() => {
		const zoomed = span < duration;
		const middle = follow && zoomed ? timeSec : center;
		return clampView(middle, span, duration);
	}, [center, duration, follow, span, timeSec]);

	const faces = useMemo(() => overview.stills.map((s) => [s[0], s[1]] as const), [overview.stills]);
	const objects = useMemo(() => overview.stills.map((s) => [s[0], s[2]] as const), [overview.stills]);
	const textPoints = useMemo(() => {
		const out: Array<readonly [number, number, number]> = [];
		for (const line of overview.text) {
			for (const [t0, t1] of line.spans) out.push([t0, 1, t1]);
		}
		return out;
	}, [overview.text]);
	const captionChanges = useMemo(() => {
		const out: Array<readonly [number, number]> = [];
		let last = "";
		for (const caption of overview.captions) {
			if (caption.caption !== last) out.push([caption.t, 1]);
			last = caption.caption;
		}
		return out;
	}, [overview.captions]);
	const chapters = useMemo(() => buildChapters(overview.captions), [overview.captions]);

	const xOf = useCallback(
		(t: number) => ((t - view.from) / Math.max(view.to - view.from, 0.001)) * width,
		[view, width],
	);
	const tOf = useCallback(
		(x: number) => {
			const t = view.from + (x / Math.max(width, 1)) * (view.to - view.from);
			return Math.max(0, Math.min(duration, t));
		},
		[duration, view, width],
	);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || width <= 0) return;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = Math.round(width * dpr);
		canvas.height = Math.round(CANVAS_HEIGHT * dpr);
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		ctx.scale(dpr, dpr);
		ctx.clearRect(0, 0, width, CANVAS_HEIGHT);
		const COLOR = laneColors(canvas);
		const laneY = (index: number) => index * (LANE_HEIGHT + LANE_GAP);
		for (let i = 0; i < LANES.length; i++) {
			ctx.fillStyle = COLOR.track;
			ctx.fillRect(0, laneY(i), width, LANE_HEIGHT);
		}
		const bars = (
			points: ReadonlyArray<readonly [number, number, number?]>,
			lane: number,
			color: string,
			top: number,
			holdSec = 0,
		) => {
			const columns = laneBuckets(points, view.from, view.to, width, holdSec);
			ctx.fillStyle = color;
			for (let x = 0; x < columns.length; x++) {
				const value = columns[x] ?? 0;
				if (value <= 0) continue;
				ctx.globalAlpha = 0.45 + 0.55 * Math.min(1, value / top);
				ctx.fillRect(x, laneY(lane), 1, LANE_HEIGHT);
			}
			ctx.globalAlpha = 1;
		};
		bars(faces, 0, COLOR.faces, 2, overview.stepSec);
		bars(objects, 1, COLOR.objects, 2, overview.stepSec);
		bars(textPoints, 2, COLOR.text, 1);
		bars(captionChanges, 3, COLOR.captions, 1);
		chapters.forEach((chapter, i) => {
			if (chapter.t1 < view.from || chapter.t0 > view.to) return;
			ctx.fillStyle = i % 2 === 0 ? COLOR.chapterA : COLOR.chapterB;
			const x = xOf(chapter.t0);
			ctx.fillRect(x, laneY(4), Math.max(1, xOf(chapter.t1) - x), LANE_HEIGHT);
		});
		for (const range of [...highlights].sort((a, b) => Number(b.standing ?? 0) - Number(a.standing ?? 0))) {
			if (range.t1 < view.from || range.t0 > view.to) continue;
			const x = xOf(range.t0);
			ctx.fillStyle = range.standing ? COLOR.standing : COLOR.highlight;
			ctx.fillRect(x, 0, Math.max(2, xOf(range.t1) - x), CANVAS_HEIGHT);
		}
		if (selection && selection.t1 >= view.from && selection.t0 <= view.to) {
			const x0 = xOf(selection.t0);
			const x1 = xOf(selection.t1);
			ctx.fillStyle = COLOR.selection;
			ctx.fillRect(x0, 0, Math.max(2, x1 - x0), CANVAS_HEIGHT);
			ctx.fillStyle = COLOR.handle;
			ctx.fillRect(x0 - 1, 0, 2, CANVAS_HEIGHT);
			ctx.fillRect(x1 - 1, 0, 2, CANVAS_HEIGHT);
		}
		if (timeSec >= view.from && timeSec <= view.to) {
			ctx.fillStyle = playheadColor(canvas);
			ctx.fillRect(xOf(timeSec) - 0.5, 0, 1, CANVAS_HEIGHT);
		}
	}, [captionChanges, chapters, faces, highlights, isDark, objects, overview.stepSec, selection, textPoints, timeSec, view, width, xOf]);

	const zoomBy = useCallback(
		(factor: number, around?: number) => {
			const anchor = around ?? timeSec;
			setSpan((current) => {
				const next = Math.max(Math.min(duration, 8), Math.min(duration, current * factor));
				// Keep the time under the pointer where it is.
				const share = (anchor - view.from) / Math.max(view.to - view.from, 0.001);
				setCenter(anchor + (0.5 - share) * next);
				return next;
			});
			if (around != null) setFollow(false);
		},
		[duration, timeSec, view],
	);

	// A React wheel handler is passive and cannot stop the dialog scrolling.
	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			const rect = canvas.getBoundingClientRect();
			zoomBy(event.deltaY > 0 ? ZOOM_STEP : 1 / ZOOM_STEP, tOf(event.clientX - rect.left));
		};
		canvas.addEventListener("wheel", onWheel, { passive: false });
		return () => canvas.removeEventListener("wheel", onWheel);
	}, [tOf, zoomBy]);

	const pointerX = (event: React.PointerEvent) =>
		event.clientX - (canvasRef.current?.getBoundingClientRect().left ?? 0);

	const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
		event.currentTarget.setPointerCapture(event.pointerId);
		const x = pointerX(event);
		if (selection) {
			if (Math.abs(x - xOf(selection.t0)) <= HANDLE_PX) {
				drag.current = { kind: "handle", edge: "start" };
				return;
			}
			if (Math.abs(x - xOf(selection.t1)) <= HANDLE_PX) {
				drag.current = { kind: "handle", edge: "end" };
				return;
			}
		}
		drag.current = event.shiftKey
			? { kind: "draw", anchor: tOf(x) }
			: { kind: "pending", startX: x, startView: view };
	};

	const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
		const x = pointerX(event);
		setHover({ x, t: tOf(x) });
		const mode = drag.current;
		if (!mode) return;
		if (mode.kind === "pending" && Math.abs(x - mode.startX) > CLICK_SLOP_PX && span < duration) {
			drag.current = { kind: "pan", startX: mode.startX, startView: mode.startView };
			setFollow(false);
			return;
		}
		if (mode.kind === "pan") {
			const secPerPx = (mode.startView.to - mode.startView.from) / Math.max(width, 1);
			setCenter((mode.startView.from + mode.startView.to) / 2 - (x - mode.startX) * secPerPx);
			return;
		}
		if (mode.kind === "draw") {
			const t = tOf(x);
			onSelectionChange({ t0: Math.min(mode.anchor, t), t1: Math.max(mode.anchor, t) });
			return;
		}
		if (mode.kind === "handle" && selection) {
			const t = tOf(x);
			if (mode.edge === "start") onSelectionChange({ t0: Math.min(t, selection.t1), t1: selection.t1 });
			else onSelectionChange({ t0: selection.t0, t1: Math.max(t, selection.t0) });
		}
	};

	const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
		const mode = drag.current;
		drag.current = null;
		if (mode?.kind === "pending") onSeek(tOf(pointerX(event)));
	};

	const hoverStill = useMemo(() => {
		if (!hover || overview.stillUrls.length === 0) return null;
		let best: [number, string] | null = null;
		for (const still of overview.stillUrls) {
			if (!best || Math.abs(still[0] - hover.t) < Math.abs(best[0] - hover.t)) best = still;
		}
		return best?.[1] ?? null;
	}, [hover, overview.stillUrls]);

	const commitClock = () => {
		if (clockDraft == null) return;
		const sec = parseTimeInput(clockDraft);
		if (sec == null || sec > duration) {
			setClockInvalid(true);
			return;
		}
		setClockInvalid(false);
		setClockDraft(null);
		onSeek(sec);
	};

	const zoomed = span < duration;
	return (
		<div className="shrink-0 border-t border-border bg-background-secondary px-4 py-2">
			<div className="mb-1.5 flex flex-wrap items-center gap-1.5">
				<input
					value={clockDraft ?? formatClock(timeSec)}
					onChange={(e) => {
						setClockDraft(e.target.value);
						setClockInvalid(false);
					}}
					onFocus={(e) => {
						setClockDraft(formatClock(timeSec));
						e.target.select();
					}}
					onBlur={() => {
						setClockDraft(null);
						setClockInvalid(false);
					}}
					onKeyDown={(e) => {
						e.stopPropagation();
						if (e.key === "Enter") commitClock();
						if (e.key === "Escape") {
							setClockDraft(null);
							setClockInvalid(false);
							e.currentTarget.blur();
						}
					}}
					aria-label={t("goToTime")}
					aria-invalid={clockInvalid}
					title={t("goToTimeHint")}
					className={`w-20 rounded-md border bg-background px-2 py-0.5 text-12px tabular-nums text-text-primary ${
						clockInvalid ? "border-red-8" : "border-border"
					}`}
				/>
				<span className="text-10px tabular-nums text-text-muted">/ {formatClock(duration)}</span>
				<button
					type="button"
					onClick={() => onSeek(Math.max(0, timeSec - overview.stepSec))}
					title={t("backShort", { sec: overview.stepSec })}
					aria-label={t("back", { sec: overview.stepSec })}
					className="rounded-md border border-border p-1 text-text-secondary hover:text-text-primary"
				>
					<Rewind size={11} />
				</button>
				<button
					type="button"
					onClick={() => onSeek(Math.min(duration, timeSec + overview.stepSec))}
					title={t("forwardShort", { sec: overview.stepSec })}
					aria-label={t("forward", { sec: overview.stepSec })}
					className="rounded-md border border-border p-1 text-text-secondary hover:text-text-primary"
				>
					<FastForward size={11} />
				</button>
				<div className="ml-auto flex items-center gap-1">
					{zoomed && !follow ? (
						<button
							type="button"
							onClick={() => setFollow(true)}
							className="rounded-md border border-border px-2 py-0.5 text-10px text-text-secondary hover:text-text-primary"
						>
							{t("backToPlayhead")}
						</button>
					) : null}
					<button
						type="button"
						disabled={span <= Math.min(duration, 8)}
						onClick={() => zoomBy(1 / ZOOM_STEP)}
						aria-label={t("zoomIn")}
						title={t("zoomIn")}
						className="rounded-md border border-border p-1 text-text-secondary hover:text-text-primary disabled:opacity-40"
					>
						<Plus size={11} />
					</button>
					<button
						type="button"
						disabled={!zoomed}
						onClick={() => zoomBy(ZOOM_STEP)}
						aria-label={t("zoomOut")}
						title={t("zoomOut")}
						className="rounded-md border border-border p-1 text-text-secondary hover:text-text-primary disabled:opacity-40"
					>
						<Minus size={11} />
					</button>
				</div>
			</div>
			<div className="grid grid-cols-[56px_minmax(0,1fr)] gap-2">
				<div className="text-10px leading-none text-text-muted">
					{LANES.map((lane) => (
						<div key={lane} className="truncate" style={{ height: LANE_HEIGHT, marginBottom: LANE_GAP, lineHeight: `${LANE_HEIGHT}px` }}>
							{t(`lanes.${lane}`)}
						</div>
					))}
				</div>
				<div ref={wrapRef} className="relative min-w-0">
					<canvas
						ref={canvasRef}
						aria-label={t("canvasLabel")}
						onPointerDown={onPointerDown}
						onPointerMove={onPointerMove}
						onPointerUp={onPointerUp}
						onPointerLeave={() => setHover(null)}
						className="block w-full cursor-pointer touch-pan-y"
						style={{ height: CANVAS_HEIGHT }}
					/>
					{hover ? (
						<div
							className="pointer-events-none absolute bottom-full z-20 mb-1 -translate-x-1/2 overflow-hidden rounded-md border border-border bg-background-elevated shadow-lg"
							style={{ left: Math.max(50, Math.min(width - 50, hover.x)) }}
						>
							{hoverStill ? (
								<img src={hoverStill} alt="" className="block h-ui-56 w-ui-100 object-cover" />
							) : null}
							<p className="px-1.5 py-0.5 text-center text-10px tabular-nums text-text-primary">{formatClock(hover.t)}</p>
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
}
