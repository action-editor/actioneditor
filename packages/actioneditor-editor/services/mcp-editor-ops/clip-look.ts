/**
 * How one clip is shown, heard and moves, in a few values under the names the tools take them by: "a bit bigger",
 * "quieter" and "take the fade off" start from these. A title's size, colour and place are always told; of everything
 * else only what is not as it is on every new clip. `editor_get_clip` has all of it.
 */
import type { Keyframe } from "@actioneditor/core";
import { isEntryKeyframe, isExitKeyframe, readClipFades } from "../../editor/clip-fades";
import { svgScaleShare } from "./graphics";
import { classifyClip, findEngineClip, isPixelSpace, type ProjectStore } from "./shared";

const short = (n: number, digits = 3) => Number(n.toFixed(digits));

export function clipLook(store: ProjectStore, clipId: string): Record<string, string | number> {
	const { tracks } = store.getState().project.timeline;
	const kind = classifyClip(store, clipId);
	const clip = kind === "media" ? tracks.flatMap((t) => t.clips).find((c) => c.id === clipId) : findEngineClip(store, clipId);
	if (!clip) return {};
	const look: Record<string, string | number> = {};
	/** A number, unless it is the usual one. */
	const tell = (name: string, value: number | undefined, usual?: number) => {
		if (value !== undefined && (usual === undefined || Math.abs(value - usual) > 0.001)) look[name] = short(value);
	};
	/** "entry fade 0.6 s", unless it takes no time. */
	const takes = (name: string, what: string | undefined, seconds: number | undefined) => {
		if (what && what !== "none" && seconds) look[name] = `${what} ${short(seconds, 2)} s`;
	};
	const several = (name: string, what: readonly string[]) => {
		if (what.length) look[name] = [...new Set(what)].join(" and ");
	};

	if ("text" in clip) {
		tell("fontSize", clip.style.fontSize);
		look.color = clip.style.color;
		if (clip.style.backgroundColor && clip.style.backgroundColor !== "transparent") look.backgroundColor = clip.style.backgroundColor;
	}
	if ("shapeType" in clip) {
		look.shape = clip.shapeType;
		if (clip.style.fill.type === "solid" && clip.style.fill.color) look.fill = clip.style.fill.color;
	}

	const { transform } = clip;
	if (transform) {
		const { width, height } = store.getState().project.settings;
		const at = isPixelSpace(kind) ? { x: transform.position.x / width + 0.5, y: transform.position.y / height + 0.5 } : transform.position;
		tell("x", at.x, kind === "text" ? undefined : 0.5);
		tell("y", at.y, kind === "text" ? undefined : 0.5);
		const scale = kind === "svg" ? svgScaleShare(store, clipId, transform) : transform.scale;
		if (Math.abs(scale.x - scale.y) > 0.001) Object.assign(look, { scaleX: short(scale.x), scaleY: short(scale.y) });
		else tell("scale", scale.x, kind === "svg" ? undefined : 1);
		tell("rotation", transform.rotation, 0);
		tell("opacity", transform.opacity, 1);
		if (transform.crop) look.crop = (["x", "y", "width", "height"] as const).map((side) => `${side} ${short(transform.crop?.[side] ?? 0)}`).join(" ");
	}
	if ("effects" in clip) several("effects", clip.effects.filter((e) => e.enabled !== false).map((e) => e.type));

	if ("volume" in clip) {
		tell("volume", clip.volume, 1);
		tell("speed", clip.speed, 1);
		if (clip.reversed) look.reversed = "true";
		tell("fadeIn", clip.fade?.fadeIn, 0);
		tell("fadeOut", clip.fade?.fadeOut, 0);
	}

	if ("animation" in clip) {
		takes("entry", clip.animation?.preset, clip.animation?.inDuration);
		takes("exit", clip.animation?.preset, clip.animation?.outDuration);
	}
	if ("entryAnimation" in clip) takes("entry", clip.entryAnimation?.type, clip.entryAnimation?.duration);
	if ("exitAnimation" in clip) takes("exit", clip.exitAnimation?.type, clip.exitAnimation?.duration);
	const keys: readonly Keyframe[] = clip.keyframes ?? [];
	const fades = readClipFades({ duration: clip.duration, keyframes: keys as Parameters<typeof readClipFades>[0]["keyframes"] });
	takes("entry", "fade", fades.fadeIn);
	takes("exit", "fade", fades.fadeOut);
	const isFade = (k: Keyframe) => k.property === "opacity" && (isEntryKeyframe(k) || isExitKeyframe(k));
	several("keyframes", keys.filter((k) => !isFade(k)).map((k) => k.property));
	if (clip.emphasisAnimation && clip.emphasisAnimation.type !== "none") look.emphasis = clip.emphasisAnimation.type;
	const next = tracks.flatMap((t) => t.transitions ?? []).find((t) => t.clipAId === clipId);
	takes("transition", next?.type, next?.duration);
	return look;
}
