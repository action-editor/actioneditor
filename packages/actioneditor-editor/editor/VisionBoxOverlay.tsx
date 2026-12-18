"use client";

import { useTranslations } from "use-intl";
import { type CSSProperties, useMemo } from "react";
import { boxesAtTime, groupStills } from "@/lib/source/vision/box-motion";
import { type DetailBox, textAt, type VisionDetailRows } from "@/lib/source/vision/details-shape";
import { useVideoClock } from "./use-video-clock";

/** `on` is the whole layer; the others are its kinds. */
export type VisionBoxToggles = { on: boolean; faces: boolean; objects: boolean; text: boolean; appearance: boolean };

export const DEFAULT_VISION_BOX_TOGGLES: VisionBoxToggles = {
	on: true,
	faces: true,
	objects: true,
	text: true,
	appearance: false,
};

const STORAGE_KEY = "source-preview-vision-boxes";

/** The viewer's last choice. Browser storage can be absent, so this falls back to the default. */
export function readVisionBoxToggles(): VisionBoxToggles {
	try {
		const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		return saved && typeof saved === "object" ? { ...DEFAULT_VISION_BOX_TOGGLES, ...saved } : DEFAULT_VISION_BOX_TOGGLES;
	} catch {
		return DEFAULT_VISION_BOX_TOGGLES;
	}
}

export function saveVisionBoxToggles(toggles: VisionBoxToggles): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(toggles));
	} catch {
		// The choice still holds until the page closes.
	}
}

const COLORS = {
	faces: "var(--orange-9)",
	objects: "var(--teal-9)",
	text: "var(--pink-9)",
	appearance: "var(--accent-9)",
} as const;

/** A page of text has dozens of thin lines, and words on each would cover the page. */
const MAX_TEXT_LABELS = 8;

type Kind = keyof typeof COLORS;

function Box({
	kind,
	box,
	frame,
	label,
	labelAt,
}: {
	kind: Kind;
	box: DetailBox;
	frame: { width: number; height: number };
	label?: string;
	labelAt: "inside" | "below" | "above";
}) {
	const color = COLORS[kind];
	const labelStyle: CSSProperties =
		labelAt === "inside" ? { left: 0, top: 0 } : labelAt === "below" ? { left: 0, top: "100%" } : { left: 0, bottom: "100%" };
	return (
		<div
			data-vision-box={kind}
			className="absolute box-border border"
			style={{
				left: `${(box.x / frame.width) * 100}%`,
				top: `${(box.y / frame.height) * 100}%`,
				width: `${(box.width / frame.width) * 100}%`,
				height: `${(box.height / frame.height) * 100}%`,
				borderColor: color,
			}}
		>
			{label ? (
				<span
					className="absolute max-w-48 truncate whitespace-nowrap px-0.5 text-9px leading-3 text-gray-12"
					style={{ ...labelStyle, backgroundColor: color }}
				>
					{label}
				</span>
			) : null}
		</div>
	);
}

/**
 * Saved boxes over the source preview, at any time, playing or not. Boxes are
 * in the pixels of the frame that was read: the source's own for a box, smaller
 * for a tab's index, which `frame` records when a row kept the size. Saved rows
 * come from a still every few seconds, so a box slides from one to the next;
 * between them it is an estimate, and a sudden move can still leave it behind.
 */
export function VisionBoxOverlay({
	video,
	rows,
	stepSec = 4,
	frame,
	textFrame,
	toggles,
}: {
	video: HTMLVideoElement | null;
	rows: VisionDetailRows;
	stepSec?: number;
	frame: { width: number; height: number } | null;
	/** The frame text boxes are in, when it is not `frame`. */
	textFrame?: { width: number; height: number } | null;
	toggles: VisionBoxToggles;
}) {
	const tr = useTranslations("editorDialogs.visionBoxOverlay");
	const t = useVideoClock(video, toggles.on);
	const faceStills = useMemo(() => groupStills(rows.faces), [rows.faces]);
	const objectStills = useMemo(() => groupStills(rows.objects), [rows.objects]);
	const lookStills = useMemo(() => groupStills(rows.appearance ?? []), [rows.appearance]);
	if (!toggles.on || !frame || !(frame.width > 0) || !(frame.height > 0)) return null;
	const textLines = toggles.text ? textAt(rows.text, t, stepSec).filter((line) => line.box) : [];
	const labelText = textLines.length <= MAX_TEXT_LABELS;
	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
			{textLines.map((line, i) =>
				line.box ? (
					<Box key={`text-${i}`} kind="text" box={line.box} frame={textFrame ?? frame} label={labelText ? (line.text ?? undefined) : undefined} labelAt="above" />
				) : null,
			)}
			{toggles.appearance
				? boxesAtTime(lookStills, t, stepSec).map((look, i) => <Box key={`look-${i}`} kind="appearance" box={look.box} frame={frame} labelAt="inside" />)
				: null}
			{toggles.objects
				? boxesAtTime(objectStills, t, stepSec).map((object, i) => (
						<Box
							key={`object-${i}`}
							kind="objects"
							box={object.box}
							frame={frame}
							label={`${object.label} ${Math.round(object.score * 100)}%`}
							labelAt="inside"
						/>
					))
				: null}
			{toggles.faces
				? boxesAtTime(faceStills, t, stepSec).map((face, i) => <Box key={`face-${i}`} kind="faces" box={face.box} frame={frame} label={tr("face")} labelAt="below" />)
				: null}
		</div>
	);
}

export const VISION_BOX_COLORS = COLORS;
