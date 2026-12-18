/**
 * lottie-renderer.ts — draw one Lottie frame on demand.
 *
 * `lottie-web` normally drives itself on `requestAnimationFrame`, which cannot
 * work for export: the compositor asks for time `T` and there is no wall clock
 * to play against (the headless worker has no rAF at all). So the animation is
 * loaded with `autoplay: false` and every frame is a `goToAndStop` seek, which
 * makes the preview and the encoded MP4 land on exactly the same frame.
 *
 * No expressions. A Lottie document can carry After Effects expressions, code
 * the full `lottie-web` player runs with `eval`; documents come with shared
 * templates, LottieFiles links and agents, so that would be someone else's
 * script in this page. The player is the light canvas build, which has no
 * expression engine, and the expressions are taken out of every document
 * before it is loaded as well (`withoutExpressions`). A property driven by an
 * expression shows its keyframed value instead.
 */

import type { LottieClip } from "@actioneditor/core";

// biome-ignore lint/suspicious/noExplicitAny: the published lottie-web types
// describe the UMD bundle, not the ESM default export, and omit
// `rendererSettings.context` — the one option this whole file depends on.
type LottiePlayer = any;
// biome-ignore lint/suspicious/noExplicitAny: see above
type AnimationItem = any;

interface LoadedAnimation {
	animation: AnimationItem;
	canvas: HTMLCanvasElement;
	width: number;
	height: number;
	/** Frames per second and in/out points as authored, for the time mapping. */
	frameRate: number;
	inPoint: number;
	outPoint: number;
}

let lottiePromise: Promise<LottiePlayer> | null = null;

function loadLottie(): Promise<LottiePlayer> {
	if (!lottiePromise) {
		// The canvas renderer without the expression engine (`lottie_light` is the
		// SVG renderer only).
		lottiePromise = import("lottie-web/build/player/lottie_light_canvas").then(
			(mod) => (mod as { default?: LottiePlayer }).default ?? mod,
		);
	}
	return lottiePromise;
}

/**
 * A copy of a Bodymovin document with every expression taken out: in the
 * format an expression is a string under the key `x` of an animated property
 * (`{ a, k, x }`, also in masks, effects and text documents). An `x` that is
 * not a string (a split position's x property, a tangent's x values) stays.
 * A copy, so the clip's own document, which is saved, is left as it came, and
 * the player (which writes into the object it is given) gets its own.
 */
export function withoutExpressions<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => withoutExpressions(item)) as T;
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			if (key === "x" && typeof item === "string") continue;
			if (key === "__proto__") continue;
			out[key] = withoutExpressions(item);
		}
		return out as T;
	}
	return value;
}

/** Cache fetched JSON per URL so scrubbing does not re-download the animation. */
const documentCache = new Map<string, Promise<Record<string, unknown>>>();

function fetchAnimationJson(url: string): Promise<Record<string, unknown>> {
	const cached = documentCache.get(url);
	if (cached) return cached;
	const pending = fetch(url).then((response) => {
		if (!response.ok) {
			throw new Error(`Failed to fetch Lottie ${url}: ${response.status}`);
		}
		return response.json();
	});
	documentCache.set(url, pending);
	pending.catch(() => documentCache.delete(url));
	return pending;
}

/**
 * The Bodymovin document behind a clip.
 *
 * Inline JSON is the durable form — it is saved with the project — so it wins.
 * A media library entry is read from its blob, and a bare URL is fetched.
 */
async function resolveAnimationData(
	clip: LottieClip,
): Promise<Record<string, unknown> | null> {
	if (clip.animationJson) {
		return clip.animationJson as unknown as Record<string, unknown>;
	}
	if (clip.mediaId) {
		const { useProjectStore } = await import("../../stores/project-store");
		const item = useProjectStore.getState().getMediaItem(clip.mediaId);
		if (item?.blob) return JSON.parse(await item.blob.text());
		if (item?.originalUrl) return fetchAnimationJson(item.originalUrl);
	}
	return clip.url ? fetchAnimationJson(clip.url) : null;
}

export class LottieRenderer {
	private animations = new Map<string, LoadedAnimation>();
	private loading = new Map<string, Promise<void>>();

	async render(
		clip: LottieClip,
		time: number,
		width: number,
		height: number,
	): Promise<HTMLCanvasElement | null> {
		if (width <= 0 || height <= 0) return null;

		await this.ensureLoaded(clip, width, height);
		const loaded = this.animations.get(clip.id);
		if (!loaded) return null;

		if (loaded.width !== width || loaded.height !== height) {
			// Re-mount at the new size: the canvas renderer bakes its viewport in.
			this.dispose(clip.id);
			await this.ensureLoaded(clip, width, height);
			const resized = this.animations.get(clip.id);
			if (!resized) return null;
			return this.seek(resized, clip, time);
		}

		return this.seek(loaded, clip, time);
	}

	/**
	 * The preview's synchronous counterpart to `render`.
	 *
	 * The editor repaints on a clock it cannot await, so the first frame after a
	 * clip appears draws nothing and kicks off the load; `onReady` asks for the
	 * repaint that then shows it. Export uses `render` instead and waits, because
	 * a frame that is one repaint late there is a frame missing from the file.
	 */
	renderSync(
		clip: LottieClip,
		time: number,
		width: number,
		height: number,
		onReady?: () => void,
	): HTMLCanvasElement | null {
		if (width <= 0 || height <= 0) return null;

		const loaded = this.animations.get(clip.id);
		if (!loaded || loaded.width !== width || loaded.height !== height) {
			if (loaded) this.dispose(clip.id);
			void this.ensureLoaded(clip, width, height).then(() => {
				if (this.animations.has(clip.id)) onReady?.();
			});
			return null;
		}

		return this.seek(loaded, clip, time);
	}

	private seek(
		loaded: LoadedAnimation,
		clip: LottieClip,
		time: number,
	): HTMLCanvasElement {
		const localTime = Math.max(0, time - clip.startTime);
		const span = Math.max(1, loaded.outPoint - loaded.inPoint);
		const rawFrame = localTime * loaded.frameRate * (clip.playbackRate || 1);
		const frame = clip.loop
			? loaded.inPoint + (rawFrame % span)
			: loaded.inPoint + Math.min(rawFrame, span - 1);

		// Seek, clear the whole canvas, then make lottie-web draw every layer.
		// Left to itself it skips a frame it has already drawn and draws nothing
		// when no value changed, so a clear before the seek left a Lottie that
		// holds still, and any second render at the same time, blank. Its own
		// clear runs under the viewport transform and can miss part of the
		// canvas, so the clear stays ours.
		loaded.animation.goToAndStop(frame, true);
		const context = loaded.canvas.getContext("2d");
		if (context) {
			context.save();
			context.setTransform(1, 0, 0, 1, 0, 0);
			context.clearRect(0, 0, loaded.canvas.width, loaded.canvas.height);
			context.restore();
		}
		// biome-ignore lint/suspicious/noExplicitAny: the renderer is missing from the published types
		const renderer = (loaded.animation as any).renderer as
			| { renderedFrame: number; renderFrame: (num: number, force?: boolean) => void }
			| undefined;
		if (renderer && renderer.renderedFrame >= 0) renderer.renderFrame(renderer.renderedFrame, true);
		return loaded.canvas;
	}

	private async ensureLoaded(
		clip: LottieClip,
		width: number,
		height: number,
	): Promise<void> {
		if (this.animations.has(clip.id)) return;
		const inFlight = this.loading.get(clip.id);
		if (inFlight) return inFlight;

		const task = (async () => {
			try {
				const source = await resolveAnimationData(clip);
				if (!source) return;
				const animationData = withoutExpressions(source);

				const lottie = await loadLottie();
				const canvas = document.createElement("canvas");
				canvas.width = width;
				canvas.height = height;
				const context = canvas.getContext("2d");
				if (!context) return;

				const animation = lottie.loadAnimation({
					renderer: "canvas",
					loop: false,
					autoplay: false,
					animationData,
					rendererSettings: {
						context,
						clearCanvas: true,
						preserveAspectRatio: "xMidYMid meet",
					},
					// biome-ignore lint/suspicious/noExplicitAny: rendererSettings.context is missing from the published types
				} as any);

				const document_ = animationData as {
					fr?: number;
					ip?: number;
					op?: number;
				};
				this.animations.set(clip.id, {
					animation,
					canvas,
					width,
					height,
					frameRate: document_.fr ?? 30,
					inPoint: document_.ip ?? 0,
					outPoint: document_.op ?? (document_.fr ?? 30),
				});
			} catch (error) {
				console.warn(`[LottieRenderer] Failed to load clip ${clip.id}`, error);
			} finally {
				this.loading.delete(clip.id);
			}
		})();

		this.loading.set(clip.id, task);
		return task;
	}

	dispose(clipId: string): void {
		const loaded = this.animations.get(clipId);
		if (!loaded) return;
		loaded.animation.destroy();
		this.animations.delete(clipId);
	}

	disposeAll(): void {
		for (const clipId of Array.from(this.animations.keys())) {
			this.dispose(clipId);
		}
	}
}

let sharedRenderer: LottieRenderer | null = null;

export function getLottieRenderer(): LottieRenderer {
	if (typeof document === "undefined") {
		throw new Error("LottieRenderer requires a DOM");
	}
	if (!sharedRenderer) sharedRenderer = new LottieRenderer();
	return sharedRenderer;
}
