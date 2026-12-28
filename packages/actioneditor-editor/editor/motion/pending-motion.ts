/**
 * Key the motion graphics a template carries but has never drawn.
 *
 * A deck composed on the server (template_component_compose, a slide's
 * `graphics`, a bulk-generate row) ships each graphic as a recipe: the
 * `openreelMotion` sideband lib/template/components/build-edit.ts writes and
 * lib/template/converter.ts collects into `_shotstack.motionByClipId`. The
 * edit JSON has no keyframe channel, so until the editor compiles that recipe
 * the clip sits still in its zone. This runs once the project is in the store
 * and turns every pending entry into keyframes, frame, mask and path through
 * the same `applyMotionToClip` the Inspector and the graphics panel use, so a
 * loaded template and an inserted graphic end up identical.
 *
 * Idempotent: a clip that already has a motion entry (the template was saved
 * from the editor after the compile) is left alone, so a save never drifts.
 */

import { svgInZone } from "@/lib/template/components/graphics-recipes";
import type { MotionSpec } from "@/lib/template/components/motion";
import type { CompiledClip } from "@/lib/template/components/types";
import type { PendingClipMotion } from "@/lib/template/converter";
import { useProjectStore } from "../../stores/project-store";
import { applyMotionToClip, getClipMotionEntry, getProjectMotionSettings, withoutBox } from "./apply-motion";
import { findEditorClip, findLottieClip } from "./editor-clips";
import { faceBoxAt } from "./face-box";
import { applyPieceExtras, applyPieceMasks, shapeInZone } from "./insert-graphic";
import { recognised } from "./look-paint";

export interface PendingMotionEntry {
	clipId: string;
	motion: PendingClipMotion;
}

export interface PendingMotionResult {
	/** Clips that got keyframes, extras or both. */
	applied: number;
	/** Entries left alone: already keyed, or their clip is not in the store. */
	skipped: number;
	errors: Array<{ clipId: string; error: string }>;
}

/** What a converted project still has to key. */
export interface ProjectWithPendingMotion {
	_shotstack?: { motionByClipId?: Record<string, PendingClipMotion> } | null;
	motion?: { clips?: Record<string, unknown> } | null;
}

/**
 * The entries to apply: every pending clip that has no motion entry yet.
 * Pure, so the test can read it without a store.
 */
export function pendingMotionPlan(
	pending: Record<string, PendingClipMotion> | null | undefined,
	existing: Record<string, unknown> | null | undefined,
): PendingMotionEntry[] {
	if (!pending) return [];
	const out: PendingMotionEntry[] = [];
	for (const [clipId, motion] of Object.entries(pending)) {
		if (!motion || typeof motion !== "object") continue;
		if (existing && Object.hasOwn(existing, clipId)) continue;
		out.push({ clipId, motion });
	}
	return out;
}

function zoneFromTransform(info: ReturnType<typeof findEditorClip>): { x: number; y: number; w: number; h: number } {
	const box = (info?.transform as { fitBox?: { x: number; y: number; w: number; h: number } } | undefined)?.fitBox;
	return box ?? { x: 0, y: 0, w: 1, h: 1 };
}

/**
 * A deck composed before 2026-12-28 has each part of a graphic shrunk by its zone once more, and a
 * graphic's later parts behind its earlier ones and behind the slide's own.
 */
function mendOlderDeck(entries: PendingMotionEntry[]): void {
	const s = useProjectStore.getState();
	const { width: W, height: H } = s.project.settings;
	const graphicRows = new Set<string | undefined>();
	for (const { clipId, motion } of entries) {
		const info = findEditorClip(clipId);
		if (!info || !motion.kind || motion.over !== undefined) continue;
		graphicRows.add(info.trackId);
		if (!motion.zone) continue;
		if (info.kind === "text") s.updateTextTransform(clipId, { scale: { x: 1, y: 1 } });
		if (info.kind === "shape") s.updateShapeTransform(clipId, { scale: shapeInZone(motion.zone, W, H) });
		const drawing = s.getSVGClip(clipId);
		if (drawing) {
			const { scale } = svgInZone(drawing.svgContent, motion.zone, W, H);
			s.updateSVGClip(clipId, { transform: { ...drawing.transform, scale: { x: scale, y: scale } } });
		}
	}
	if (graphicRows.size === 0) return;
	const { project } = useProjectStore.getState();
	const { tracks } = project.timeline;
	const graphics = (...types: string[]) => tracks.filter((row) => types.includes(row.type) && graphicRows.has(row.id)).reverse();
	const inFront = [...graphics("text"), ...graphics("graphics"), ...graphics("image", "video")];
	const first = tracks.findIndex((row) => ["text", "graphics", "image", "video"].includes(row.type));
	const behind = tracks.slice(first).filter((row) => !inFront.includes(row));
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: [...tracks.slice(0, first), ...inFront, ...behind] } } });
}

/** Apply every pending entry of a project now in the store. */
export async function applyPendingMotion(
	project: ProjectWithPendingMotion | null | undefined,
): Promise<PendingMotionResult> {
	const pending = project?._shotstack?.motionByClipId;
	const entries = pendingMotionPlan(pending, project?.motion?.clips);
	const result: PendingMotionResult = { applied: 0, skipped: 0, errors: [] };
	if (entries.length === 0) return result;
	if (typeof window === "undefined") {
		result.skipped = entries.length;
		return result;
	}
	const settings = getProjectMotionSettings();
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const history = useProjectStore.getState().actionHistory;
	const group = history.beginGroup("Motion graphics");
	try {
		if (!project?.motion?.clips) mendOlderDeck(entries);
		// From back to front, as an insert goes: each ring is laid over those of the pictures behind it.
		const rows = useProjectStore.getState().project.timeline.tracks.map((track) => track.id);
		const depth = ({ clipId }: PendingMotionEntry) => rows.indexOf(findEditorClip(clipId)?.trackId ?? "");
		for (const { clipId, motion } of entries.sort((a, b) => depth(b) - depth(a))) {
			if (getClipMotionEntry(clipId)) {
				result.skipped += 1;
				continue;
			}
			const info = findEditorClip(clipId) ?? (await findLottieClip(clipId));
			if (!info) {
				result.skipped += 1;
				continue;
			}
			let touched = false;
			if (motion.spec) {
				const face = settings.avoidFace ? await faceBoxAt(info.startTime).catch(() => null) : null;
				const res = await applyMotionToClip(clipId, withoutBox(clipId, motion.kind, motion.spec as Partial<MotionSpec>), {
					group: false,
					face,
					beats: [],
					...(motion.zone ? { zone: motion.zone } : {}),
					...(motion.kind ? { kind: motion.kind, paint: recognised(clipId, motion.kind) } : {}),
					// The composer already put the kind's sounds on the SFX lane.
					soundsEnabled: false,
				});
				if (!res.ok) {
					result.errors.push({ clipId, error: res.error ?? "motion did not compile" });
					continue;
				}
				touched = true;
			}
			const hasExtras = motion.pathPoints || motion.zoomTo || motion.fillLength || motion.wipeReveal || motion.maskHole;
			if (hasExtras) {
				const piece = {
					zone: motion.zone ?? zoneFromTransform(info),
					duration: info.duration,
					...(motion.pathPoints ? { pathPoints: motion.pathPoints } : {}),
					...(motion.zoomTo ? { zoomTo: motion.zoomTo } : {}),
					...(motion.fillLength ? { fillLength: true } : {}),
					...(motion.wipeReveal ? { wipeReveal: motion.wipeReveal } : {}),
					...(motion.maskHole ? { maskHole: motion.maskHole } : {}),
				} as CompiledClip;
				try {
					applyPieceExtras(piece, clipId, W, H);
					await applyPieceMasks(piece, clipId, W, H);
					touched = true;
				} catch (err) {
					result.errors.push({ clipId, error: err instanceof Error ? err.message : String(err) });
					continue;
				}
			}
			if (info.kind === "media") {
				const s = useProjectStore.getState();
				if (motion.muted) {
					s.setClipVolume(clipId, 0);
					touched = true;
				}
				if (motion.rotate3d) {
					s.updateClipRotate3D(clipId, motion.rotate3d);
					touched = true;
				}
			}
			if (touched) result.applied += 1;
			else result.skipped += 1;
		}
	} finally {
		history.endGroup();
		// A load is the baseline, not a step the user took: neither undo stack keeps it.
		history.clear();
		useProjectStore.setState((s) => ({ clipUndoStack: s.clipUndoStack.filter((e) => e.groupId !== group) }));
	}
	return result;
}
