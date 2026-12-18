/**
 * bake-recorder.ts — record a canvas animation to WebM without needing anyone to
 * be looking at the page.
 *
 * Both presenter bakes drive a MediaRecorder off a canvas. The talking-object one
 * stepped its loop with `requestAnimationFrame`, which a hidden or uncomposited
 * page never calls: on the headless worker `editor_add_presenter` sat at 35%
 * indefinitely — kept alive by its own progress heartbeat, waiting for a frame
 * callback that was never going to come. A timer tick behaves the same either
 * way, and a frame-indexed clock makes the output the length it claims to be
 * rather than a function of how long each draw happened to take.
 *
 * Pacing stays real-time (one tick per frame interval) because MediaRecorder
 * timestamps frames as they arrive: a loop that ran flat out would produce a
 * video shorter than the narration it has to stay in sync with.
 */

export interface CanvasBakeOptions {
	/** The surface the encoder reads — the packed canvas, where alpha is packed. */
	canvas: HTMLCanvasElement;
	fps: number;
	durationSec: number;
	mimeType: string;
	/** Draw frame `index`, which will be shown at `t` seconds. */
	drawFrame: (t: number, index: number) => void;
	/** 0..1, once per frame. */
	onProgress?: (frac: number) => void;
	signal?: AbortSignal;
}

/**
 * How long to wait for the encoder to flush after the last frame. Bounded
 * because the caller's heartbeat defeats the relay's stall watchdog, so a
 * MediaRecorder that never fires `onstop` would hang the job forever; the chunks
 * already collected are a usable video, so a slow flush degrades to a slightly
 * truncated presenter rather than to nothing at all.
 */
const FLUSH_TIMEOUT_MS = 15_000;

/** Null when the encoder produced nothing, so the caller can fall back. */
export async function recordCanvasBake(
	opts: CanvasBakeOptions,
): Promise<Blob | null> {
	const fps = Math.max(1, Math.round(opts.fps));
	const totalFrames = Math.max(1, Math.ceil(opts.durationSec * fps));
	const frameDuration = 1000 / fps;

	const stream = opts.canvas.captureStream(fps);
	const chunks: BlobPart[] = [];
	const rec = new MediaRecorder(stream, { mimeType: opts.mimeType });
	rec.ondataavailable = (e) => {
		if (e.data && e.data.size > 0) chunks.push(e.data);
	};
	const flushed = new Promise<void>((resolve) => {
		rec.onstop = () => resolve();
	});

	rec.start();
	let frame = 0;
	await new Promise<void>((resolve) => {
		const tick = () => {
			if (opts.signal?.aborted) return resolve();
			opts.drawFrame(frame / fps, frame);
			frame++;
			opts.onProgress?.(frame / totalFrames);
			if (frame >= totalFrames) return resolve();
			setTimeout(tick, frameDuration);
		};
		tick();
	});

	rec.stop();
	await Promise.race([
		flushed,
		new Promise<void>((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS)),
	]);
	for (const track of stream.getTracks()) track.stop();

	const blob = new Blob(chunks, { type: "video/webm" });
	return blob.size > 0 ? blob : null;
}
