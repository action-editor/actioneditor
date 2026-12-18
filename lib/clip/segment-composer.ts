/**
 * segment-composer.ts — Compose optional intro/outro segments around a main clip.
 *
 * Resolves a {@link SegmentSpec} (image / video / clip / template / AI presenter
 * hook) into a timeline clip, prepends/appends it to the main video track, and
 * shifts the main clip so the composed order is `[intro?] + [main] + [outro?]`.
 * Returns the resolved segment durations so callers can offset overlays/captions
 * relative to the main segment.
 *
 * The AI-hook kind reuses Feature 4 (avatar) / Feature 4b (talking object): it
 * bakes a short presenter clip from a script and inserts it as a video segment.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type {
	SegmentSpec,
	VideoTemplateSettings,
} from "../video-template/types";

export interface ComposeSegmentsOptions {
	mainClipId: string;
	/** Main clip duration in seconds (endSec - startSec). */
	mainDuration: number;
	introSpec?: SegmentSpec | null;
	outroSpec?: SegmentSpec | null;
	targetRatio: string;
	width: number;
	height: number;
	context: MediaEditorContext;
	/** Settings used to bake AI-hook presenters (avatar/talking-object). */
	aiHookSettings?: VideoTemplateSettings;
	/** Theme used by AI talking-object hooks. */
	aiHookTheme?: import("../video-template/types").ResolvedTheme;
}

export interface ComposeSegmentsResult {
	introDuration: number;
	mainDuration: number;
	outroDuration: number;
}

interface ResolvedSegment {
	/** URL of an image/video asset to insert (already uploaded/hosted). */
	assetUrl?: string;
	/** Whether the asset is a video (vs still image). */
	isVideo: boolean;
	durationSeconds: number;
}

const DEFAULT_SEGMENT_SECONDS = 3;

/** Resolve a SegmentSpec into an insertable asset + duration (null = skip). */
async function resolveSegment(
	spec: SegmentSpec | null | undefined,
	opts: ComposeSegmentsOptions,
): Promise<ResolvedSegment | null> {
	if (!spec || spec.kind === "none") return null;

	switch (spec.kind) {
		case "image":
			if (!spec.assetUrl) return null;
			return { assetUrl: spec.assetUrl, isVideo: false, durationSeconds: spec.durationSeconds ?? DEFAULT_SEGMENT_SECONDS };
		case "video":
			if (!spec.assetUrl) return null;
			return { assetUrl: spec.assetUrl, isVideo: true, durationSeconds: spec.durationSeconds ?? DEFAULT_SEGMENT_SECONDS };
		case "clip":
		case "template":
			// Best-effort: treat a URL-like ref as a hosted asset.
			if (spec.assetUrl) return { assetUrl: spec.assetUrl, isVideo: true, durationSeconds: spec.durationSeconds ?? DEFAULT_SEGMENT_SECONDS };
			console.warn(`[segment-composer] ${spec.kind} segment needs a resolved asset URL; skipping`);
			return null;
		case "ai-hook":
			return resolveAiHook(spec, opts);
		default:
			return null;
	}
}

/** Bake an avatar / talking-object presenter from a script (Feature 4 / 4b). */
async function resolveAiHook(
	spec: SegmentSpec,
	opts: ComposeSegmentsOptions,
): Promise<ResolvedSegment | null> {
	const script = spec.aiHookScript?.trim();
	if (!script || !opts.aiHookSettings) {
		console.warn("[segment-composer] ai-hook missing script/settings; skipping");
		return null;
	}
	try {
		if (spec.aiHookMode === "talking-object") {
			const { prepareTalkingObject } = await import("../video-template/talking-object");
			const { resolveTheme } = await import("../video-template/themes");
			const theme = opts.aiHookTheme ?? (await resolveTheme(opts.aiHookSettings, script));
			const res = await prepareTalkingObject({
				narration: script,
				settings: opts.aiHookSettings,
				theme,
				context: opts.context,
				width: Math.min(512, opts.width),
				height: Math.min(512, opts.height),
				background: theme.background ?? "#0b0b12",
			});
			if (!res?.videoUrl) return null;
			return { assetUrl: res.videoUrl, isVideo: true, durationSeconds: res.speech.duration || DEFAULT_SEGMENT_SECONDS };
		}
		// Default: avatar presenter.
		const { prepareAvatar } = await import("../video-template/avatar");
		const res = await prepareAvatar({
			narration: script,
			settings: opts.aiHookSettings,
			context: opts.context,
			width: Math.min(512, opts.width),
			height: Math.min(512, opts.height),
			background: opts.aiHookTheme?.background ?? "#0b0b12",
		});
		if (!res?.videoUrl) return null;
		return { assetUrl: res.videoUrl, isVideo: true, durationSeconds: res.speech.duration || DEFAULT_SEGMENT_SECONDS };
	} catch (err) {
		console.warn("[segment-composer] ai-hook bake failed:", err);
		return null;
	}
}

/** Import an asset URL as media and add it as a clip at `startTime`. */
async function insertSegmentClip(
	assetUrl: string,
	startTime: number,
	duration: number,
): Promise<boolean> {
	try {
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const store = useProjectStore.getState();
		const res = await fetch(assetUrl, { credentials: "omit" });
		const blob = await res.blob();
		const file = new File([blob], `segment-${Date.now()}.${blob.type.includes("video") ? "webm" : "png"}`, {
			type: blob.type,
		});
		const mediaResult = await store.importMedia(file);
		if (!mediaResult.success) return false;

		const fresh = useProjectStore.getState();
		// Reuse the first video track for continuity with the main clip.
		const videoTrack = fresh.project.timeline.tracks.find((t) => t.type === "video");
		if (!videoTrack) return false;
		const mediaItems = fresh.project.mediaLibrary.items;
		const mediaItem = mediaItems[mediaItems.length - 1];
		if (!mediaItem) return false;

		await fresh.addClip(videoTrack.id, mediaItem.id, startTime);
		const after = useProjectStore.getState();
		const added = after.project.timeline.tracks
			.find((t) => t.id === videoTrack.id)
			?.clips.slice(-1)[0];
		if (added) {
			// Constrain the new clip to the segment duration.
			await after.trimClip(added.id, 0, duration);
			await useProjectStore.getState().moveClip(added.id, startTime, videoTrack.id);
		}
		return true;
	} catch (err) {
		console.warn("[segment-composer] segment insert failed:", err);
		return false;
	}
}

/**
 * Compose intro/outro around the main clip. Resolves segments, inserts them, and
 * shifts the main clip by the intro duration. Returns the segment durations.
 */
export async function composeSegments(
	opts: ComposeSegmentsOptions,
): Promise<ComposeSegmentsResult> {
	const intro = await resolveSegment(opts.introSpec, opts);
	const outro = await resolveSegment(opts.outroSpec, opts);

	const introDuration = intro?.durationSeconds ?? 0;
	const mainDuration = opts.mainDuration;
	const outroDuration = outro?.durationSeconds ?? 0;

	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");

	// Shift the main clip to make room for the intro.
	if (introDuration > 0) {
		try {
			const store = useProjectStore.getState();
			const track = store.project.timeline.tracks.find((t) =>
				t.clips.some((c) => c.id === opts.mainClipId),
			);
			if (track) await store.moveClip(opts.mainClipId, introDuration, track.id);
		} catch (err) {
			console.warn("[segment-composer] main clip shift failed:", err);
		}
	}

	if (intro?.assetUrl) await insertSegmentClip(intro.assetUrl, 0, introDuration);
	if (outro?.assetUrl) {
		await insertSegmentClip(outro.assetUrl, introDuration + mainDuration, outroDuration);
	}

	return { introDuration, mainDuration, outroDuration };
}
