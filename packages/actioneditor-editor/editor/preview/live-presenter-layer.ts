/**
 * preview/live-presenter-layer.ts — Live editor presenter layer (Feature 4 / 4b).
 *
 * Rebuilds the AI presenter (3D avatar or 2.5D talking object) as a LIVE,
 * playhead-driven layer in the editor preview, reconstructed from the persisted
 * `avatars` / `talkingObjects` extension blocks rather than replayed from the
 * baked overlay video. While a presenter's live layer is ready, the preview skips
 * its baked overlay clip and composites the live render instead (the baked WebM
 * is still used for export, so ShotStack parity is preserved).
 *
 * The controller is owned by `Preview.tsx`: `sync()` reconciles renderers with
 * the current project on load/edit, `getReadyClipIds()` tells the compositor
 * which baked clips to skip, and `renderInto()` composites the live frames using
 * the same `drawFrameWithTransform` math as a normal video clip.
 */

import type { Keyframe } from "@actioneditor/core";
import { AvatarLayerRenderer, type FramedPresenter } from "./avatar-layer-renderer";
import { drawFrameWithTransform, getAnimatedTransform } from "./canvas-renderers";
import type { ClipTransform } from "./types";
import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "@/lib/editor/extensions";
import type { AvatarExt, TalkingObjectExt } from "@/lib/editor/extensions";
import { visemeAtTime } from "@/lib/speech/headtts-bridge";
import {
	resolveAvatarGlbFromExt,
	resolveTalkingObjectBodyUrl,
	coerceAnchors,
} from "@/lib/video-template/presenter-reconstruct";
import {
	resolveKit,
	loadTalkingObjectAssets,
	drawTalkingObjectFrame,
	CENTERED_ANCHORS,
	type TalkingObjectAssets,
} from "@/lib/video-template/talking-object-render";

const SRC_DIM = 512;

/** Minimal structural clip shape needed to time + place the live layer. */
interface PresenterClip {
	id: string;
	startTime: number;
	duration: number;
	transform?: ClipTransform;
	keyframes?: Keyframe[];
}

interface MetadataStoreLike {
	getState: () => { getMetadata: () => { merge?: Array<{ find: string; replace: string }> } };
}
interface ProjectLike {
	timeline?: { tracks?: Array<{ clips?: PresenterClip[] }> };
}

type Entry =
	| {
			kind: "avatar";
			clipId: string;
			renderer: AvatarLayerRenderer;
			visemes: AvatarExt["visemes"];
			ready: boolean;
			disposed: boolean;
	  }
	| {
			kind: "talking";
			clipId: string;
			canvas: HTMLCanvasElement;
			ctx: CanvasRenderingContext2D;
			assets: TalkingObjectAssets | null;
			visemes: TalkingObjectExt["visemes"];
			ready: boolean;
			disposed: boolean;
	  };

export class LivePresenterLayer {
	private entries = new Map<string, Entry>();
	private metadataStore: MetadataStoreLike;
	private syncSeq = 0;

	constructor(metadataStore: MetadataStoreLike) {
		this.metadataStore = metadataStore;
	}

	/** Parse the persisted avatar/talking-object blocks from the merge field. */
	private readPresenterExt(): {
		avatars: Record<string, AvatarExt>;
		talkingObjects: Record<string, TalkingObjectExt>;
	} {
		try {
			const merge = this.metadataStore.getState().getMetadata().merge ?? [];
			const entry = merge.find((m) => m && m.find === OPENREEL_EXT_MERGE_KEY);
			if (!entry?.replace) return { avatars: {}, talkingObjects: {} };
			const ext = parseExtensions(entry.replace);
			return { avatars: ext?.avatars ?? {}, talkingObjects: ext?.talkingObjects ?? {} };
		} catch {
			return { avatars: {}, talkingObjects: {} };
		}
	}

	private clipExists(project: ProjectLike, clipId: string): boolean {
		const tracks = project.timeline?.tracks ?? [];
		for (const t of tracks) {
			if ((t.clips ?? []).some((c) => c.id === clipId)) return true;
		}
		return false;
	}

	/**
	 * Reconcile live renderers with the project's persisted presenters. Loads any
	 * new presenter's GLB / body assets (async) and disposes ones that are gone.
	 * Safe to call repeatedly; only acts on diffs.
	 */
	async sync(project: ProjectLike): Promise<void> {
		const seq = ++this.syncSeq;
		const { avatars, talkingObjects } = this.readPresenterExt();

		const desired = new Set<string>();
		for (const id of Object.keys(avatars)) if (this.clipExists(project, id)) desired.add(id);
		for (const id of Object.keys(talkingObjects)) if (this.clipExists(project, id)) desired.add(id);

		// Dispose entries that are no longer present.
		for (const [id, entry] of [...this.entries]) {
			if (!desired.has(id)) {
				this.disposeEntry(entry);
				this.entries.delete(id);
			}
		}

		// Create new entries.
		for (const id of desired) {
			if (this.entries.has(id)) continue;
			if (avatars[id]) {
				await this.createAvatarEntry(id, avatars[id], seq);
			} else if (talkingObjects[id]) {
				await this.createTalkingEntry(id, talkingObjects[id], seq);
			}
		}
	}

	private async createAvatarEntry(clipId: string, ext: AvatarExt & FramedPresenter, seq: number): Promise<void> {
		const renderer = new AvatarLayerRenderer(SRC_DIM, SRC_DIM);
		const entry: Entry = {
			kind: "avatar",
			clipId,
			renderer,
			visemes: ext.visemes,
			ready: false,
			disposed: false,
		};
		this.entries.set(clipId, entry);
		try {
			const glbUrl = await resolveAvatarGlbFromExt(ext);
			if (!glbUrl || entry.disposed || seq !== this.syncSeq) {
				if (entry.disposed) renderer.dispose();
				return;
			}
			// As its baked video, which is what the export shows, was framed.
			const ok = await renderer.loadAvatar(glbUrl, ext.framing ?? "height");
			if (entry.disposed) {
				renderer.dispose();
				return;
			}
			if (ok) {
				entry.ready = true;
				console.log("[live-presenter] VRM live layer ready for:", clipId);
			} else {
				console.warn("[live-presenter] VRM live layer failed, falling back to baked clip for:", clipId);
				renderer.dispose();
			}
		} catch (err) {
			console.warn("[live-presenter] avatar load failed:", err);
			entry.ready = false;
		}
	}

	private async createTalkingEntry(
		clipId: string,
		ext: TalkingObjectExt & FramedPresenter,
		seq: number,
	): Promise<void> {
		const canvas = document.createElement("canvas");
		canvas.width = SRC_DIM;
		canvas.height = SRC_DIM;
		const ctx = canvas.getContext("2d");
		const entry: Entry = {
			kind: "talking",
			clipId,
			canvas,
			ctx: ctx as CanvasRenderingContext2D,
			assets: null,
			visemes: ext.visemes,
			ready: false,
			disposed: false,
		};
		this.entries.set(clipId, entry);
		if (!ctx) return;

		// 3D talking objects reuse the avatar renderer path; fall through to 2.5D
		// only for the default tier (the persisted body image drives the puppet).
		try {
			if (ext.mode === "3d" && ext.glbUrl) {
				// Swap this entry for an avatar-style renderer driven by the GLB.
				const renderer = new AvatarLayerRenderer(SRC_DIM, SRC_DIM);
				const avatarEntry: Entry = {
					kind: "avatar",
					clipId,
					renderer,
					visemes: ext.visemes,
					ready: false,
					disposed: false,
				};
				this.entries.set(clipId, avatarEntry);
				const ok = await renderer.loadAvatar(ext.glbUrl, ext.framing ?? "height");
				if (avatarEntry.disposed) {
					renderer.dispose();
					return;
				}
				avatarEntry.ready = ok;
				if (!ok) renderer.dispose();
				if (ok) return;
				// Fall back to 2.5D below if the GLB failed.
				this.entries.set(clipId, entry);
			}

			const bodyUrl = resolveTalkingObjectBodyUrl(ext);
			if (!bodyUrl) return;
			const kit = await resolveKit(ext.mouthSet);
			if (!kit || entry.disposed || seq !== this.syncSeq) return;
			const assets = await loadTalkingObjectAssets({
				bodyImageUrl: bodyUrl,
				kit,
				anchors: coerceAnchors(ext.anchors, CENTERED_ANCHORS),
			});
			if (entry.disposed) return;
			entry.assets = assets;
			entry.ready = !!assets;
		} catch (err) {
			console.warn("[live-presenter] talking-object load failed:", err);
			entry.ready = false;
		}
	}

	private disposeEntry(entry: Entry): void {
		entry.disposed = true;
		if (entry.kind === "avatar") {
			try {
				entry.renderer.dispose();
			} catch {
				/* ignore */
			}
		}
	}

	/** Clip ids whose live layer is ready (the compositor should skip these baked clips). */
	getReadyClipIds(): Set<string> {
		const ids = new Set<string>();
		for (const [id, entry] of this.entries) if (entry.ready) ids.add(id);
		return ids;
	}

	hasReady(): boolean {
		for (const entry of this.entries.values()) if (entry.ready) return true;
		return false;
	}

	/**
	 * Composite every active, ready presenter into `ctx` at `time` (project
	 * seconds), placed/scaled by the clip's transform exactly like its baked
	 * overlay would be.
	 */
	renderInto(
		ctx: CanvasRenderingContext2D,
		project: ProjectLike,
		time: number,
		canvasWidth: number,
		canvasHeight: number,
		instant = false,
	): void {
		if (this.entries.size === 0) return;
		const tracks = project.timeline?.tracks ?? [];
		for (const [clipId, entry] of this.entries) {
			if (!entry.ready) continue;
			let clip: PresenterClip | undefined;
			for (const t of tracks) {
				clip = (t.clips ?? []).find((c) => c.id === clipId);
				if (clip) break;
			}
			if (!clip) continue;
			if (time < clip.startTime || time >= clip.startTime + clip.duration) continue;

			const localTime = time - clip.startTime;
			let frame: HTMLCanvasElement | null = null;
			if (entry.kind === "avatar") {
				const viseme = visemeAtTime(entry.visemes ?? [], localTime);
				// Snap when scrubbing (single frame); lerp for smooth live playback.
				if (instant) entry.renderer.setViseme(viseme);
				else entry.renderer.blendToViseme(viseme);
				frame = entry.renderer.render();
			} else if (entry.assets) {
				drawTalkingObjectFrame(entry.ctx, {
					W: SRC_DIM,
					H: SRC_DIM,
					assets: entry.assets,
					t: localTime,
					viseme: visemeAtTime(entry.visemes ?? [], localTime),
				});
				frame = entry.canvas;
			}
			if (!frame) continue;

			const transform = getAnimatedTransform(
				(clip.transform ?? {}) as ClipTransform,
				clip.keyframes,
				localTime,
			);
			drawFrameWithTransform(ctx, frame, transform, canvasWidth, canvasHeight);
		}
	}

	dispose(): void {
		for (const entry of this.entries.values()) this.disposeEntry(entry);
		this.entries.clear();
	}
}
