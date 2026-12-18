/**
 * Contact sheet for graphics: one frame at each suggestion's midpoint (a plan
 * nobody has applied yet) or at each graphic clip's midpoint on the timeline,
 * tiled into a single strip so an agent or a person checks every graphic at
 * a glance. Frames come from the same export engine `editor_render_preview`
 * uses (`getExportEngine().exportFrame`), shrunk to 320 px tiles; the strip
 * stays in the tab as a data URL (and a blob URL) — nothing is uploaded.
 *
 * The time and tiling helpers are pure so tests can cover them without a
 * canvas.
 */

import { getGraphicKind } from "@/lib/template/components/graphics-catalog";
import type { McpProgress } from "../../services/mcp-relay-client";
import { getClipMotion } from "./apply-motion";
import type { GraphicSuggestion } from "./types";

export const CONTACT_SHEET_TILE_WIDTH = 320;
export const CONTACT_SHEET_PER_ROW = 8;
/** Keep a strip of 64 frames well under the canvas size browsers refuse. */
export const CONTACT_SHEET_MAX_FRAMES = 64;

export interface ContactSheetFrame {
	/** Timeline seconds. */
	time: number;
	clipId?: string;
	kind?: string;
	/** The suggestion's beat text, for the label. */
	label?: string;
}

export interface ContactSheetArgs {
	suggestions?: GraphicSuggestion[];
	/** Every clip on the timeline whose stored motion is not null. */
	timeline?: boolean;
}

export interface ContactSheetResult {
	/** data:image/jpeg URL of the strip. */
	url: string;
	/** blob: URL for the same image, when the tab can make one. */
	blobUrl?: string;
	frames: ContactSheetFrame[];
	width: number;
	height: number;
	/** Families that could not be loaded: their text is in a fallback font in the tiles. */
	fontsMissing?: string[];
	fontsWarning?: string;
}

/** A clip as the time picker needs it; motion is what `getClipMotion` returned. */
export interface TimelineClipLike {
	id: string;
	startTime: number;
	duration: number;
	motion: unknown;
	kind?: string;
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

/** Midpoint of every suggestion, in timeline seconds; the kind's default length fills a missing duration. */
export function suggestionFrames(suggestions: GraphicSuggestion[]): ContactSheetFrame[] {
	return suggestions
		.filter((s) => s && typeof s.atSec === "number" && Number.isFinite(s.atSec))
		.map((s) => {
			const seconds =
				typeof s.durationSec === "number" && s.durationSec > 0
					? s.durationSec
					: (getGraphicKind(s.kind)?.defaultSeconds ?? 4);
			return {
				time: round2(Math.max(0, s.atSec) + seconds / 2),
				kind: s.kind,
				...(s.beatText ? { label: s.beatText } : {}),
			};
		})
		.sort((a, b) => a.time - b.time)
		.slice(0, CONTACT_SHEET_MAX_FRAMES);
}

/** Midpoint of every clip that carries a motion spec (or "custom"); untouched clips are skipped. */
export function timelineFrames(clips: TimelineClipLike[]): ContactSheetFrame[] {
	return clips
		.filter((c) => c.motion !== null && c.motion !== undefined && c.duration > 0)
		.map((c) => ({
			time: round2(c.startTime + c.duration / 2),
			clipId: c.id,
			...(c.kind ? { kind: c.kind } : {}),
		}))
		.sort((a, b) => a.time - b.time)
		.slice(0, CONTACT_SHEET_MAX_FRAMES);
}

/** Rows and columns for `n` tiles at most `perRow` wide. */
export function tileLayout(n: number, perRow = CONTACT_SHEET_PER_ROW): { cols: number; rows: number } {
	const count = Math.max(0, Math.floor(n));
	if (count === 0) return { cols: 0, rows: 0 };
	return { cols: Math.min(perRow, count), rows: Math.ceil(count / perRow) };
}

async function collectTimelineClips(): Promise<TimelineClipLike[]> {
	const { useProjectStore } = await import("../../stores/project-store");
	const state = useProjectStore.getState();
	const project = state.project;
	const out: TimelineClipLike[] = [];
	const motionOf = (id: string): unknown => {
		try {
			return getClipMotion(id);
		} catch {
			return null;
		}
	};
	for (const track of project.timeline.tracks) {
		for (const clip of track.clips ?? []) {
			out.push({
				id: clip.id,
				startTime: clip.startTime,
				duration: clip.duration,
				motion: motionOf(clip.id),
				kind: track.type,
			});
		}
	}
	const textClips = (() => {
		try {
			return state.getAllTextClips();
		} catch {
			return project.textClips ?? [];
		}
	})();
	for (const clip of textClips) {
		out.push({
			id: clip.id,
			startTime: clip.startTime,
			duration: clip.duration,
			motion: motionOf(clip.id),
			kind: "text",
		});
	}
	return out;
}

/** Render the strip in the open editor tab. */
export async function renderContactSheet(
	args: ContactSheetArgs,
	onProgress?: McpProgress,
): Promise<ContactSheetResult> {
	if (typeof document === "undefined") throw new Error("The contact sheet renders in a browser tab");
	const report = onProgress ?? (() => {});
	const frames = args.timeline
		? timelineFrames(await collectTimelineClips())
		: suggestionFrames(Array.isArray(args.suggestions) ? args.suggestions : []);
	if (frames.length === 0) {
		throw new Error(
			args.timeline
				? "No clip on the timeline has a motion spec yet (editor_set_motion or a graphic insert first)"
				: "Pass beats (seconds), or timeline: true",
		);
	}

	const { waitForEditorReady } = await import("@/lib/editor/automation");
	await waitForEditorReady();
	const { useProjectStore } = await import("../../stores/project-store");
	const { hydrateProjectMediaBlobs } = await import("@/lib/media/hydrate-project-blobs");
	await hydrateProjectMediaBlobs({
		requireVideoBlobs: false,
		onProgress: (message) => report({ phase: "loading", message, progress: 10 }),
	});
	const project = useProjectStore.getState().project;
	const canvasW = Math.max(1, project.settings.width);
	const canvasH = Math.max(1, project.settings.height);
	const tileW = CONTACT_SHEET_TILE_WIDTH;
	const tileH = Math.max(1, Math.round((tileW * canvasH) / canvasW));
	const labelH = 18;
	const { cols, rows } = tileLayout(frames.length);

	const sheet = document.createElement("canvas");
	sheet.width = cols * tileW;
	sheet.height = rows * (tileH + labelH);
	const ctx = sheet.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is unavailable in this tab");
	ctx.fillStyle = "#111";
	ctx.fillRect(0, 0, sheet.width, sheet.height);

	const { getExportEngine, getVideoEngine } = await import("@actioneditor/core");
	// The tiles are judged by eye, so they wait for the project's fonts like
	// every other still (lib/fonts/render-fonts.ts).
	const { ensureLiveProjectFonts } = await import("@/lib/fonts/render-fonts");
	const fontsMissing = await ensureLiveProjectFonts(project);
	const engine = getExportEngine();
	await engine.initialize();
	const hasVideo = project.timeline.tracks.some((t) => t.type === "video" && (t.clips?.length ?? 0) > 0);
	try {
		if (hasVideo) {
			// A still pulled out of a video needs a settled decoder (see renderCurrentProjectFrame).
			try {
				getVideoEngine().clearVideoElementCache();
			} catch {}
			engine.setRenderMode("cpu");
		}
		for (let i = 0; i < frames.length; i++) {
			const frame = frames[i];
			report({
				phase: "rendering",
				message: `Frame ${i + 1} of ${frames.length} at ${frame.time.toFixed(2)}s`,
				progress: 10 + Math.round((i / frames.length) * 85),
			});
			const result = await engine.exportFrame(project, frame.time, {
				format: "jpg",
				quality: 80,
				width: tileW,
				height: tileH,
			});
			const x = (i % cols) * tileW;
			const y = Math.floor(i / cols) * (tileH + labelH);
			if (result.success && result.blob) {
				const bitmap = await createImageBitmap(result.blob);
				ctx.drawImage(bitmap, x, y, tileW, tileH);
				bitmap.close();
			} else {
				ctx.fillStyle = "#400";
				ctx.fillRect(x, y, tileW, tileH);
			}
			ctx.fillStyle = "#000";
			ctx.fillRect(x, y + tileH, tileW, labelH);
			ctx.fillStyle = "#eee";
			ctx.font = "12px system-ui, sans-serif";
			ctx.textBaseline = "middle";
			const label = [`${frame.time.toFixed(2)}s`, frame.kind, frame.label].filter(Boolean).join("  ");
			ctx.fillText(label.slice(0, 48), x + 6, y + tileH + labelH / 2, tileW - 12);
		}
	} finally {
		engine.setRenderMode("auto");
	}

	report({ phase: "done", message: "Contact sheet ready", progress: 100 });
	const url = sheet.toDataURL("image/jpeg", 0.85);
	const blobUrl = await new Promise<string | undefined>((resolve) => {
		try {
			sheet.toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : undefined), "image/jpeg", 0.85);
		} catch {
			resolve(undefined);
		}
	});
	const { fontsMissingWarning } = await import("@/lib/fonts/web-fonts");
	return {
		url,
		...(blobUrl ? { blobUrl } : {}),
		frames,
		width: sheet.width,
		height: sheet.height,
		...(fontsMissing.length > 0 ? { fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) } : {}),
	};
}
