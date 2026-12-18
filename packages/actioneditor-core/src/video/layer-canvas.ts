/**
 * A reusable canvas for rendering one layer of a frame.
 *
 * The text and graphics engines used to allocate a fresh full-frame canvas on
 * every render call, one per text or shape clip per frame. Each caller draws
 * the result straight into the frame it is compositing and drops the canvas,
 * but an accelerated 2D canvas keeps its GPU texture until the JS object is
 * garbage collected, and the few bytes the wrapper holds on the heap never
 * bring that forward. On the worker boxes five text layers at 1080x1920 were
 * 40 MB of VRAM per rendered frame, filling a 12 GB card at 2.5 GB/s until
 * the export's frame readback failed and the retry ladder shrank the output.
 *
 * `acquire` hands out the same canvas every time, resized to the frame and
 * reset to default context state. Callers that keep the canvas must draw it
 * before the next render call; an async renderer that can be re-entered
 * cycles through `slots` canvases so a result stays intact across the tick in
 * which its caller consumes it.
 */

export type LayerCanvasElement = OffscreenCanvas | HTMLCanvasElement;
export type LayerCanvasContext =
  | OffscreenCanvasRenderingContext2D
  | CanvasRenderingContext2D;

export interface AcquiredLayerCanvas {
  canvas: LayerCanvasElement;
  ctx: LayerCanvasContext;
}

interface Slot {
  canvas: LayerCanvasElement;
  ctx: LayerCanvasContext;
}

export class LayerCanvas {
  private slots: Slot[] = [];
  private next = 0;

  constructor(private readonly slotCount: number = 1) {}

  /** Null when no canvas backend exists (server render). */
  acquire(width: number, height: number): AcquiredLayerCanvas | null {
    let slot = this.slots[this.next];
    if (!slot) {
      const created = createSlot(width, height);
      if (!created) return null;
      slot = created;
      this.slots[this.next] = slot;
    }
    this.next = (this.next + 1) % this.slotCount;

    const { canvas, ctx } = slot;
    if (canvas.width !== width || canvas.height !== height) {
      // Resizing replaces the backing store and resets the context state.
      canvas.width = width;
      canvas.height = height;
    } else {
      const reset = (ctx as { reset?: () => void }).reset;
      if (typeof reset === "function") {
        // Clears the canvas and returns every piece of context state
        // (transform, alpha, composite op, filter, shadows, clip) to default.
        reset.call(ctx);
      } else {
        // Older engines: reassigning the size is the one call that drops a
        // leftover clip region along with the pixels.
        canvas.width = width;
      }
    }
    return { canvas, ctx };
  }
}

function createSlot(width: number, height: number): Slot | null {
  let canvas: LayerCanvasElement;
  if (typeof OffscreenCanvas !== "undefined") {
    canvas = new OffscreenCanvas(width, height);
  } else if (typeof document !== "undefined") {
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
  } else {
    return null;
  }
  const ctx = canvas.getContext("2d") as LayerCanvasContext | null;
  if (!ctx) return null;
  return { canvas, ctx };
}
