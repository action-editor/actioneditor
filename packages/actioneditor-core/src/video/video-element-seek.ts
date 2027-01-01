/**
 * Park a video element on one moment of its file and wait until the picture
 * for that moment is the one it shows.
 *
 * The export's video-element decode path asks for one moment per output frame,
 * a thirtieth of a second apart. Two things used to hand it the wrong picture:
 *
 *  - a seek was skipped when the element already sat within 50 ms of the
 *    moment asked for, which is more than one output frame: every second frame
 *    reused the picture before it, so a 25 or 30 frames a second source came
 *    out at 15 distinct pictures a second;
 *  - `seeked` says the element has the data for the new moment, not that the
 *    new picture is the one a draw reads. On a busy page the picture arrives a
 *    little later, and a draw right after `seeked` copies the old one.
 *
 *  - a moment that is exactly where a frame starts (a 30 frames a second file
 *    read 30 times a second, which is what a template render does with
 *    reframed footage) landed on the frame before it about one time in three,
 *    measured in Chrome. `seekMoment` asks for a moment just inside the frame.
 *
 * So a seek is skipped only when the element is already on that exact moment,
 * and after `seeked` the picture is waited for (requestVideoFrameCallback)
 * where the browser can say when it arrives.
 */

/** What this needs of an HTMLVideoElement, so a test can stand in for one. */
export interface SeekableVideo {
  readyState: number;
  currentTime: number;
  addEventListener(type: "seeked", listener: () => void): void;
  removeEventListener(type: "seeked", listener: () => void): void;
  requestVideoFrameCallback?: (callback: (now: number, metadata: unknown) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

/** Kept with the element between seeks. */
export interface VideoSeekState {
  /** Seeks in a row whose picture was never reported. */
  frameMisses: number;
}

export interface VideoSeekTimings {
  /** How long a seek may take before it is given up on. */
  seekTimeoutMs: number;
  /** How long to wait for the picture after `seeked`. */
  frameWaitMs: number;
}

/** The element counts as already there only this close to the moment asked for. */
export const SAME_MOMENT_S = 0.001;
/** A seek that lands further than this from the moment asked for has failed (about 3 frames at 30 a second). */
export const SEEK_TOLERANCE_S = 0.1;
/**
 * After this many seeks in a row with no picture reported, stop waiting for
 * one: a page in the background is not told about pictures at all, and waiting
 * on every frame would only slow its export down.
 */
export const FRAME_MISS_LIMIT = 3;

/** How far past the moment asked for a seek aims, so it lands inside that moment's frame and not on its edge. */
export const INSIDE_FRAME_S = 0.002;

/**
 * The moment to seek to for the picture at `time`: just inside the frame, and
 * never past the end of the file. A clip that goes on after its file has ended
 * holds the last picture, as the other decoders do: a browser stops at the end,
 * which then counted as the wrong moment, and the frame came out black.
 */
export function seekMoment(time: number, duration: number): number {
  const inside = time + INSIDE_FRAME_S;
  return Number.isFinite(duration) && duration > 0 ? Math.min(inside, duration) : inside;
}

export const DEFAULT_SEEK_TIMINGS: VideoSeekTimings = {
  // Seeking deep into a long source can take well over a second on the first frame.
  seekTimeoutMs: 15_000,
  frameWaitMs: 250,
};

export type VideoSeekOutcome = "ok" | "timeout" | "no-data" | "wrong-time";

export async function parkVideoOn(
  video: SeekableVideo,
  time: number,
  state: VideoSeekState,
  timings: VideoSeekTimings = DEFAULT_SEEK_TIMINGS,
): Promise<VideoSeekOutcome> {
  // Already on this very moment with a picture: nothing to do.
  if (video.readyState >= 2 && Math.abs(video.currentTime - time) < SAME_MOMENT_S) {
    return "ok";
  }

  // Ask to be told about the next picture BEFORE the seek starts, so the one
  // this seek brings cannot arrive unseen.
  let framePresented = false;
  let onFrame: (() => void) | null = null;
  let frameHandle: number | null = null;
  const watchFrame =
    state.frameMisses < FRAME_MISS_LIMIT && typeof video.requestVideoFrameCallback === "function";
  if (watchFrame) {
    frameHandle = video.requestVideoFrameCallback!(() => {
      framePresented = true;
      frameHandle = null;
      onFrame?.();
    });
  }
  const dropFrameWatch = () => {
    if (frameHandle !== null) {
      try {
        video.cancelVideoFrameCallback?.(frameHandle);
      } catch {}
      frameHandle = null;
    }
  };

  // The `seeked` listener is registered before `currentTime` is set, so a fast
  // seek cannot report back before anyone is listening.
  const seeked = await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      video.removeEventListener("seeked", onSeeked);
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    const onSeeked = () => finish(true);
    video.addEventListener("seeked", onSeeked);
    timer = setTimeout(() => finish(false), timings.seekTimeoutMs);
    video.currentTime = time;
  });

  if (!seeked) {
    dropFrameWatch();
    return "timeout";
  }

  if (watchFrame && !framePresented) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        onFrame = null;
        resolve();
      }, timings.frameWaitMs);
      onFrame = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  if (watchFrame) {
    if (framePresented) state.frameMisses = 0;
    else {
      state.frameMisses++;
      dropFrameWatch();
    }
  }

  // `seeked` can fire with a stale currentTime or with no picture yet; drawing
  // then ships a black or old frame that counts as decoded.
  if (video.readyState < 2) return "no-data";
  if (Math.abs(video.currentTime - time) > SEEK_TOLERANCE_S) return "wrong-time";
  return "ok";
}
