/**
 * game-host.ts — running someone else's Three.js scene on our clock.
 *
 * A game and a video editor disagree about who owns time. A game runs its own
 * `requestAnimationFrame` loop against the wall clock and accumulates state; an
 * exporter asks for frame 1,742 and expects the same pixels every time. You
 * cannot have both, so this inverts the relationship: the game is loaded into
 * a sandboxed iframe, its loop is never started, and the host calls `step()`
 * once per frame with the exact delta the timeline says has passed.
 *
 * That means an arbitrary game will NOT work here. A game that reads
 * `performance.now()`, calls `requestAnimationFrame` itself, or uses unseeded
 * `Math.random()` will drift between the preview and the export, and no amount
 * of hosting fixes that from the outside. What works is a module that
 * implements the contract below — which for most Three.js projects means
 * deleting their animate loop and exposing what it used to call.
 *
 * The iframe is sandboxed with `allow-scripts` and no `allow-same-origin`, so
 * the guest gets a null origin: no cookies, no storage, no reach into the
 * editor's DOM. Everything crosses by `postMessage`.
 */

/** How long a guest gets to load and to answer a frame before it is given up on. */
const READY_TIMEOUT_MS = 15000;
const FRAME_TIMEOUT_MS = 5000;

export interface GameHostOptions {
  /** Module URL implementing the guest contract. Loaded inside the sandbox. */
  readonly moduleUrl: string;
  readonly width: number;
  readonly height: number;
  /** Passed to the guest's `init`, for scene selection, difficulty, whatever. */
  readonly params?: Record<string, unknown>;
  /** Seed the guest must use for any randomness. Same seed, same take. */
  readonly seed?: number;
}

interface PendingFrame {
  resolve: (bitmap: ImageBitmap | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * The document loaded into the sandbox. It knows nothing about the game beyond
 * the four functions it may export, and it never schedules a frame itself.
 */
function hostDocument(moduleUrl: string): string {
  return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:transparent}</style>
<script type="module">
const post = (message, transfer) => parent.postMessage(message, "*", transfer ?? []);
let game = null;
let canvas = null;

// A guest that reaches for these is not frame-steppable, and would silently
// desync an export rather than fail. Taking them away turns that into an error
// at load, which is the only point at which it can still be fixed.
window.requestAnimationFrame = () => {
  throw new Error("requestAnimationFrame is not available: export step(dt) instead of running your own loop.");
};
window.cancelAnimationFrame = () => {};

/** Deterministic PRNG, so a take repeats exactly. Replaces Math.random. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

addEventListener("message", async (event) => {
  const data = event.data;
  try {
    if (data.type === "init") {
      Math.random = mulberry32(data.seed ?? 1);
      canvas = document.createElement("canvas");
      canvas.width = data.width;
      canvas.height = data.height;
      document.body.appendChild(canvas);
      const module = await import(${JSON.stringify(moduleUrl)});
      game = module.default ?? module;
      if (typeof game.step !== "function" || typeof game.render !== "function") {
        throw new Error("the module must export step(dt) and render()");
      }
      await game.init?.({ canvas, width: data.width, height: data.height, params: data.params, random: Math.random });
      post({ type: "ready", api: { pose: typeof game.pose === "function", reset: typeof game.reset === "function" } });
      return;
    }

    if (data.type === "frame") {
      if (!game || !canvas) throw new Error("frame before init");
      // Reset then replay from zero when asked for a time before the last one:
      // stepping backwards is meaningless to a simulation, and seeking is the
      // normal case in an editor.
      if (data.rewind) await game.reset?.();
      for (const dt of data.steps) game.step(dt);
      game.render();
      const bitmap = await createImageBitmap(canvas);
      post({ type: "frame", id: data.id, bitmap, pose: game.pose?.() ?? null }, [bitmap]);
      return;
    }
  } catch (error) {
    post({ type: "error", id: data?.id, message: String(error && error.message ? error.message : error) });
  }
});
post({ type: "loaded" });
<\/script>`;
}

/**
 * A guest game, driven one frame at a time.
 *
 * `frameAt` is the whole interface: give it a timeline time and get back the
 * picture the game would be showing then. Because a simulation cannot be
 * evaluated at an arbitrary instant the way a keyframe can, the host keeps the
 * guest's clock and replays from the start whenever asked to go backwards —
 * correct, and the reason a heavy game is slow to scrub.
 */
export class GameHost {
  private readonly frame: HTMLIFrameElement;
  private readonly options: GameHostOptions;
  private readonly pending = new Map<number, PendingFrame>();
  private ready: Promise<void>;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;
  private nextId = 1;
  private guestTime = 0;
  private disposed = false;

  /** Fixed simulation step. A varying dt makes a physics result path-dependent. */
  private readonly stepSec: number;

  constructor(options: GameHostOptions, frameRate = 30) {
    this.options = options;
    this.stepSec = 1 / frameRate;

    this.frame = document.createElement("iframe");
    this.frame.setAttribute("sandbox", "allow-scripts");
    this.frame.style.cssText =
      "position:absolute;width:0;height:0;border:0;visibility:hidden";
    this.frame.srcdoc = hostDocument(options.moduleUrl);

    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    const timeout = setTimeout(() => {
      this.rejectReady?.(new Error("the game did not become ready in time"));
    }, READY_TIMEOUT_MS);
    this.ready.finally(() => clearTimeout(timeout));

    window.addEventListener("message", this.onMessage);
    document.body.appendChild(this.frame);
  }

  private onMessage = (event: MessageEvent): void => {
    if (event.source !== this.frame.contentWindow) return;
    const data = event.data as Record<string, unknown>;

    if (data.type === "loaded") {
      this.frame.contentWindow?.postMessage(
        {
          type: "init",
          width: this.options.width,
          height: this.options.height,
          params: this.options.params ?? {},
          seed: this.options.seed ?? 1,
        },
        "*",
      );
      return;
    }

    if (data.type === "ready") {
      this.resolveReady?.();
      return;
    }

    if (data.type === "error") {
      const error = new Error(String(data.message));
      const id = data.id as number | undefined;
      if (typeof id === "number") this.settle(id, error);
      else this.rejectReady?.(error);
      return;
    }

    if (data.type === "frame") {
      const id = data.id as number;
      const entry = this.pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve((data.bitmap as ImageBitmap) ?? null);
    }
  };

  private settle(id: number, error: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.reject(error);
  }

  /** The frame the guest would be showing at `time` seconds into the take. */
  async frameAt(time: number): Promise<ImageBitmap | null> {
    if (this.disposed) return null;
    await this.ready;

    const rewind = time < this.guestTime - 1e-6;
    const from = rewind ? 0 : this.guestTime;
    const count = Math.max(0, Math.round((time - from) / this.stepSec));
    const steps = new Array(count).fill(this.stepSec);
    this.guestTime = from + count * this.stepSec;

    const id = this.nextId++;
    return new Promise<ImageBitmap | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`the game did not return frame ${id} in time`));
      }, FRAME_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.frame.contentWindow?.postMessage({ type: "frame", id, steps, rewind }, "*");
    });
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener("message", this.onMessage);
    for (const id of Array.from(this.pending.keys())) {
      this.settle(id, new Error("the game host was disposed"));
    }
    this.frame.remove();
  }
}
