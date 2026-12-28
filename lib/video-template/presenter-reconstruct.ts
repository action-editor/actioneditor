/**
 * video-template/presenter-reconstruct.ts — Rebuild an AI presenter (avatar /
 * talking object) from its persisted extension block.
 *
 * The presenter persists as a compact block in `__OPENREEL_EXT__` (`avatars` /
 * `talkingObjects`, keyed by the overlay clip id) plus a baked overlay video
 * clip on the timeline. These helpers reconstruct the presenter purely from the
 * ext block so:
 *   - the live editor layer can resolve the GLB / body + kit (preview), and
 *   - the editor / regenerate path can re-bake the overlay video if its asset is
 *     missing (self-heal), without re-running TTS or the LLM.
 *
 * They never throw and degrade to `null` so callers can fall back to the
 * round-tripped baked clip.
 */

import type {
	AvatarExt,
	TalkingObjectExt,
	VisemeKeyframe,
} from "../editor/extensions";
import type { FramedPresenter } from "@/packages/actioneditor-editor/editor/preview/avatar-layer-renderer";
import type { FaceAnchors } from "./talking-object-render";

/** Duration (s) implied by a viseme timeline (end of the last keyframe). */
export function visemeDuration(visemes?: VisemeKeyframe[]): number {
	if (!visemes || visemes.length === 0) return 3;
	const last = visemes[visemes.length - 1];
	return Math.max(1, last.t + last.d);
}

/** Coerce the loosely-typed persisted anchors into a full {@link FaceAnchors}. */
export function coerceAnchors(
	anchors: TalkingObjectExt["anchors"] | undefined,
	fallback: FaceAnchors,
): FaceAnchors {
	if (!anchors) return { ...fallback };
	const pick = (
		a: { x: number; y: number; scale?: number } | undefined,
		f: { x: number; y: number; scale: number },
	) => (a ? { x: a.x, y: a.y, scale: a.scale ?? f.scale } : { ...f });
	return {
		mouth: pick(anchors.mouth, fallback.mouth),
		leftEye: pick(anchors.leftEye, fallback.leftEye),
		rightEye: pick(anchors.rightEye, fallback.rightEye),
	};
}

/** Resolve an avatar URL from an AvatarExt (custom URL, preset manifest, or first). */
export async function resolveAvatarGlbFromExt(ext: AvatarExt): Promise<string | null> {
	if (ext.source === "custom" && ext.customGlbUrl) return ext.customGlbUrl;
	try {
		const { loadAvatarManifest } = await import("./avatar");
		const manifest = await loadAvatarManifest();
		if (ext.presetId) {
			const found = manifest.avatars.find((a) => a.id === ext.presetId);
			if (found) return found.file;
		}
		return manifest.avatars[0]?.file ?? null;
	} catch {
		return null;
	}
}

/** The stable body image for a talking object (uploaded cutout or AI svg data url). */
export function resolveTalkingObjectBodyUrl(ext: TalkingObjectExt): string | null {
	return ext.bodyImageUrl ?? ext.cutoutUrl ?? ext.uploadedCharacterUrl ?? null;
}

export interface RebakeOptions {
	width?: number;
	height?: number;
	fps?: number;
	/**
	 * Opaque card color to bake behind the presenter, used only when the re-bake
	 * cannot pack the alpha into the frames. Defaults to the color persisted on
	 * the ext block, so a fallback re-bake reproduces the original card.
	 */
	background?: string;
	signal?: AbortSignal;
}

/**
 * Result of a re-bake: the video plus how it carries its transparency, which the
 * caller has to record on the media item or every decode draws the matte.
 */
export interface RebakeResult {
	blob: Blob;
	alphaPacking?: "vertical-matte";
}

/** Re-bake the avatar overlay from its ext block. */
export async function rebakeAvatarFromExt(
	ext: AvatarExt & FramedPresenter,
	opts: RebakeOptions = {},
): Promise<RebakeResult | null> {
	if (!ext.visemes?.length) return null;
	const glbUrl = await resolveAvatarGlbFromExt(ext);
	if (!glbUrl) return null;
	try {
		const { bakeAvatarVideo } = await import("./avatar");
		return await bakeAvatarVideo({
			glbUrl,
			visemes: ext.visemes,
			duration: visemeDuration(ext.visemes),
			width: opts.width,
			height: opts.height,
			fps: opts.fps,
			background: opts.background ?? ext.background,
			framing: ext.framing ?? "height",
			signal: opts.signal,
		});
	} catch (err) {
		console.warn("[presenter-reconstruct] avatar re-bake failed:", err);
		return null;
	}
}

/** Re-bake the talking-object overlay from its ext block. */
export async function rebakeTalkingObjectFromExt(
	ext: TalkingObjectExt & FramedPresenter,
	opts: RebakeOptions = {},
): Promise<RebakeResult | null> {
	if (!ext.visemes?.length) return null;
	const background = opts.background ?? ext.background;
	try {
		// 3D tier: reuse the avatar bake on a conforming GLB.
		if (ext.mode === "3d" && ext.glbUrl) {
			const { bakeAvatarVideo } = await import("./avatar");
			const b = await bakeAvatarVideo({
				glbUrl: ext.glbUrl,
				visemes: ext.visemes,
				duration: visemeDuration(ext.visemes),
				width: opts.width,
				height: opts.height,
				fps: opts.fps,
				background,
				framing: ext.framing ?? "height",
				signal: opts.signal,
			});
			if (b) return b;
		}

		const bodyImageUrl = resolveTalkingObjectBodyUrl(ext);
		if (!bodyImageUrl) return null;
		const { resolveKit, CENTERED_ANCHORS } = await import("./talking-object-render");
		const kit = await resolveKit(ext.mouthSet);
		if (!kit) return null;
		const { bakeTalkingObjectVideo } = await import("./talking-object");
		return await bakeTalkingObjectVideo({
			body: { imageUrl: bodyImageUrl, anchors: coerceAnchors(ext.anchors, CENTERED_ANCHORS) },
			kit,
			visemes: ext.visemes,
			duration: visemeDuration(ext.visemes),
			width: opts.width,
			height: opts.height,
			fps: opts.fps,
			background,
			signal: opts.signal,
		});
	} catch (err) {
		console.warn("[presenter-reconstruct] talking-object re-bake failed:", err);
		return null;
	}
}
