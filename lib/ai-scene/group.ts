/**
 * ai-scene-group.ts — timing math for AI Scene groups on the timeline.
 *
 * A scene is a run of ordinary video clips ("hops") that plays end-to-end with
 * no gaps. Dragging any hop moves the whole run; changing one hop's length
 * ripples the ones after it. Keeping that arithmetic here — free of the project
 * store, React, and the extension blob — is what makes it testable and what
 * keeps the inspector's duration field and the timeline's trim handle agreeing
 * on one number instead of drifting apart.
 */

import { localMotionMaxSec } from "./local-motion";
import type { AiSceneExt } from "../editor/extensions";
import { motionMaxSec } from "../speech/placement";

/** Shortest hop we will place. Below this the clip is not clickable. */
export const MIN_HOP_SEC = 0.5;

/** Where one hop sits on its track. */
export interface HopTiming {
	clipId: string;
	startTime: number;
	duration: number;
}

/** Longest single hop the render backend will produce. */
export function maxHopSec(backend?: string | null): number {
	return motionMaxSec(backend);
}

/**
 * Longest hop *this* scene will produce.
 *
 * A local scene is bounded by its frame budget rather than by Wan's 81 frames,
 * and that bound moves with the frame rate, so the cap has to come from the
 * scene and not from a backend name.
 */
export function sceneHopMaxSec(
	scene: Pick<AiSceneExt, "mode" | "localMotion">,
	backend?: string | null,
): number {
	if (scene.mode === "local") return localMotionMaxSec(scene.localMotion?.fps);
	return maxHopSec(backend);
}

function round(sec: number): number {
	return Math.round(sec * 1000) / 1000;
}

/** The scene containing `clipId`, or null. Hops belong to exactly one scene. */
export function findSceneForClip(
	scenes: Record<string, AiSceneExt> | undefined | null,
	clipId: string,
): { sceneId: string; scene: AiSceneExt } | null {
	if (!scenes) return null;
	for (const [sceneId, scene] of Object.entries(scenes)) {
		if (scene.clipIds.includes(clipId)) return { sceneId, scene };
	}
	return null;
}

/** The scene whose hops span `time`, or null. Used to decide what a `+` means. */
export function findSceneAtTime(
	scenes: Record<string, AiSceneExt> | undefined | null,
	hopsBySceneId: (sceneId: string) => HopTiming[],
	time: number,
): { sceneId: string; scene: AiSceneExt } | null {
	if (!scenes) return null;
	for (const [sceneId, scene] of Object.entries(scenes)) {
		const span = groupSpan(hopsBySceneId(sceneId));
		if (!span) continue;
		if (time >= span.start && time < span.end) return { sceneId, scene };
	}
	return null;
}

/** Outer bounds of a group, or null when it has no hops. */
export function groupSpan(
	hops: HopTiming[],
): { start: number; end: number } | null {
	if (hops.length === 0) return null;
	let start = Number.POSITIVE_INFINITY;
	let end = 0;
	for (const hop of hops) {
		if (hop.startTime < start) start = hop.startTime;
		const hopEnd = hop.startTime + hop.duration;
		if (hopEnd > end) end = hopEnd;
	}
	return { start: round(start), end: round(end) };
}

/**
 * Lay hops end-to-end from `groupStart`, preserving order and durations.
 *
 * This is the invariant every other operation restores: a scene reads as one
 * shot, so a gap between two hops would play as a freeze.
 */
export function packHops(hops: HopTiming[], groupStart?: number): HopTiming[] {
	let cursor = round(groupStart ?? groupSpan(hops)?.start ?? 0);
	return hops.map((hop) => {
		const placed = { ...hop, startTime: cursor, duration: round(hop.duration) };
		cursor = round(cursor + placed.duration);
		return placed;
	});
}

/**
 * Move the entire group by `deltaSec`, clamped so it cannot start before zero.
 *
 * Clamping the group rather than each hop is deliberate: clamping per hop would
 * let the first hop stop at zero while the rest kept sliding, which is exactly
 * the split the group is supposed to prevent.
 */
export function moveGroup(hops: HopTiming[], deltaSec: number): HopTiming[] {
	const span = groupSpan(hops);
	if (!span) return hops;
	const delta = Math.max(deltaSec, -span.start);
	return hops.map((hop) => ({
		...hop,
		startTime: round(hop.startTime + delta),
	}));
}

/** Move the group so it starts exactly at `startTime` (never below zero). */
export function moveGroupTo(hops: HopTiming[], startTime: number): HopTiming[] {
	const span = groupSpan(hops);
	if (!span) return hops;
	return moveGroup(hops, Math.max(0, startTime) - span.start);
}

/**
 * Set one hop's length and repack the hops after it.
 *
 * `maxSec` is the backend's cap. Asking for longer is not an error the caller
 * has to pre-check — it clamps, and the inspector shows the cap next to the
 * field so the number the user sees is the number that renders.
 */
export function setHopDuration(
	hops: HopTiming[],
	clipId: string,
	durationSec: number,
	opts?: { minSec?: number; maxSec?: number },
): HopTiming[] {
	const min = opts?.minSec ?? MIN_HOP_SEC;
	const max = opts?.maxSec ?? Number.POSITIVE_INFINITY;
	const next = Math.min(max, Math.max(min, Number(durationSec) || min));
	const index = hops.findIndex((hop) => hop.clipId === clipId);
	if (index < 0) return hops;
	const resized = hops.map((hop, i) =>
		i === index ? { ...hop, duration: round(next) } : hop,
	);
	return packHops(resized, groupSpan(hops)?.start ?? 0);
}

/**
 * Drop a hop and close the gap it leaves.
 *
 * The group keeps its start time, so deleting a middle hop pulls the tail
 * forward rather than shifting the whole scene.
 */
export function removeHop(hops: HopTiming[], clipId: string): HopTiming[] {
	const start = groupSpan(hops)?.start ?? 0;
	return packHops(
		hops.filter((hop) => hop.clipId !== clipId),
		start,
	);
}

/** Append a hop at the end of the group. */
export function appendHop(
	hops: HopTiming[],
	clipId: string,
	durationSec: number,
): HopTiming[] {
	const span = groupSpan(hops);
	return [
		...hops,
		{
			clipId,
			startTime: span ? span.end : 0,
			duration: round(Math.max(MIN_HOP_SEC, durationSec)),
		},
	];
}

/** Reorder hops to match `clipIds`, then repack. Unlisted hops keep their order at the end. */
export function reorderHops(hops: HopTiming[], clipIds: string[]): HopTiming[] {
	const start = groupSpan(hops)?.start ?? 0;
	const byId = new Map(hops.map((hop) => [hop.clipId, hop]));
	const ordered: HopTiming[] = [];
	for (const clipId of clipIds) {
		const hop = byId.get(clipId);
		if (hop) {
			ordered.push(hop);
			byId.delete(clipId);
		}
	}
	for (const hop of hops) {
		if (byId.has(hop.clipId)) ordered.push(hop);
	}
	return packHops(ordered, start);
}

/**
 * Start still for a hop being appended after `previous`.
 *
 * An I2V hop that starts on the previous hop's last frame cuts invisibly; one
 * that starts on the previous hop's *authored* start still restarts the shot.
 * Prefer the last frame, and fall back only when it was never stamped.
 */
export function chainedStartStill(previous?: {
	lastFrameUrl?: string;
	endFrameUrl?: string;
	startFrameUrl?: string;
}): string | undefined {
	if (!previous) return undefined;
	return (
		previous.lastFrameUrl?.trim() ||
		previous.endFrameUrl?.trim() ||
		previous.startFrameUrl?.trim() ||
		undefined
	);
}
