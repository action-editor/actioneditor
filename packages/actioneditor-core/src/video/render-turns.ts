import type { VideoEngine } from "./video-engine";

type RenderFrame = VideoEngine["renderFrame"];

/** How long a render waits for the one before it before it goes ahead anyway. */
export const RENDER_TURN_WAIT_MS = 5000;

const SERIALIZED = Symbol.for("openreel.serializedRenders");

/**
 * One render at a time on `engine`.
 *
 * renderFrame paints every layer into one composite canvas the engine keeps
 * per size, and awaits between layers (a video decode, the Lottie and 3D
 * providers), so two renders of the same size that overlap paint into the same
 * canvas and each snapshot can hold the other's layers. The Lottie and 3D
 * providers also keep one canvas per clip, which an overlapping render re-seeks.
 * The editor has one engine for everything: the hidden playback controller
 * re-renders the playhead on every project change, and the agent's frame tool,
 * the contact sheet and the export all render through it. So a frame asked for
 * right after an edit showed a Lottie twice, and an export with anything else
 * rendering beside it came out with that render's layers in some frames.
 *
 * Each call now waits for the one before it to settle. A render that has not
 * settled after `waitMs` no longer holds the next one up: the next one drops
 * the shared canvas, so the engine makes a new one for it, and the late render
 * keeps drawing on the canvas it already holds.
 */
export function serializeRenders(engine: VideoEngine, waitMs = RENDER_TURN_WAIT_MS): void {
	const host = engine as unknown as {
		[SERIALIZED]?: true;
		compositeCanvas: unknown;
		renderFrame: RenderFrame;
	};
	if (host[SERIALIZED]) return;
	host[SERIALIZED] = true;
	const render: RenderFrame = engine.renderFrame.bind(engine);
	let previous: Promise<void> = Promise.resolve();
	/** Renders in flight on the engine's current composite canvas. */
	let onCanvas = 0;
	/** Bumped whenever the canvas is dropped, so a late render does not count against the new one. */
	let canvasGeneration = 0;
	host.renderFrame = async (project, time, targetWidth, targetHeight) => {
		const before = previous;
		let settle!: () => void;
		previous = new Promise<void>((resolve) => {
			settle = resolve;
		});
		try {
			await waitAtMost(before, waitMs);
			if (onCanvas > 0) {
				host.compositeCanvas = null;
				canvasGeneration++;
				onCanvas = 0;
			}
			const generation = canvasGeneration;
			onCanvas++;
			try {
				return await render(project, time, targetWidth, targetHeight);
			} finally {
				if (generation === canvasGeneration) onCanvas--;
			}
		} finally {
			settle();
		}
	};
}

function waitAtMost(turn: Promise<void>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	return Promise.race([turn, timeout]).finally(() => clearTimeout(timer));
}
