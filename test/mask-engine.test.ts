/**
 * Regression coverage for the mask pipeline.
 *
 * These exercise bookkeeping and compositing structure, not pixels: the alpha
 * cache keyed by revision, the revision bump on every mutation, the zero-cost
 * path when a clip has no masks, and the persistence round-trip. Node has no
 * canvas, so a recording stub stands in for OffscreenCanvas and we assert on the
 * sequence of draw operations instead of on output images.
 */

type Op = { op: string; args: unknown[] };

/** Counts full rasterizations so cache hits are observable. */
let rasterCount = 0;

class StubContext {
  ops: Op[] = [];
  canvas: StubCanvas;
  globalCompositeOperation = "source-over";
  globalAlpha = 1;
  filter = "none";
  fillStyle = "";
  strokeStyle = "";
  lineWidth = 1;
  lineJoin = "miter";

  constructor(canvas: StubCanvas) {
    this.canvas = canvas;
  }

  private record(op: string, ...args: unknown[]) {
    this.ops.push({ op, args });
  }

  clearRect(...a: unknown[]) {
    this.record("clearRect", ...a);
  }
  fillRect(...a: unknown[]) {
    this.record("fillRect", ...a);
  }
  beginPath() {
    this.record("beginPath");
  }
  closePath() {
    this.record("closePath");
  }
  moveTo(...a: unknown[]) {
    this.record("moveTo", ...a);
  }
  lineTo(...a: unknown[]) {
    this.record("lineTo", ...a);
  }
  bezierCurveTo(...a: unknown[]) {
    this.record("bezierCurveTo", ...a);
  }
  quadraticCurveTo(...a: unknown[]) {
    this.record("quadraticCurveTo", ...a);
  }
  fill() {
    rasterCount++;
    this.record("fill");
  }
  stroke() {
    this.record("stroke");
  }
  save() {
    this.record("save");
  }
  restore() {
    this.record("restore");
  }
  translate(...a: unknown[]) {
    this.record("translate", ...a);
  }
  scale(...a: unknown[]) {
    this.record("scale", ...a);
  }
  rotate(...a: unknown[]) {
    this.record("rotate", ...a);
  }
  setTransform(...a: unknown[]) {
    this.record("setTransform", ...a);
  }
  drawImage(source: unknown, ...a: unknown[]) {
    this.record("drawImage", source, ...a);
  }
  getImageData(_x: number, _y: number, w: number, h: number) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  }
  putImageData(...a: unknown[]) {
    this.record("putImageData", ...a);
  }
}

class StubCanvas {
  width: number;
  height: number;
  private ctx: StubContext;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.ctx = new StubContext(this);
  }

  getContext(_kind: string) {
    return this.ctx;
  }
}

const g = globalThis as unknown as Record<string, unknown>;
g.OffscreenCanvas = StubCanvas;

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

function assertEqual(actual: unknown, expected: unknown, msg: string) {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

async function main() {
  const { MaskEngine } = await import(
    "../packages/actioneditor-core/src/video/mask-engine"
  );
  const { drawClipWithMasks, clearMaskCompositorPool } = await import(
    "../packages/actioneditor-core/src/video/mask-compositor"
  );

  const square = {
    points: [
      { x: 0.2, y: 0.2 },
      { x: 0.8, y: 0.2 },
      { x: 0.8, y: 0.8 },
      { x: 0.2, y: 0.8 },
    ],
    closed: true,
  };

  // --- revision bumps ------------------------------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    const mask = engine.createDrawnMask("clip-a", square);
    assertEqual(engine.getMask(mask.id)?.revision, 0, "new mask starts at rev 0");

    engine.setFeathering(mask.id, 4);
    assertEqual(engine.getMask(mask.id)?.revision, 1, "feathering bumps revision");

    engine.setInverted(mask.id, true);
    assertEqual(engine.getMask(mask.id)?.revision, 2, "inverted bumps revision");

    engine.setExpansion(mask.id, 3);
    assertEqual(engine.getMask(mask.id)?.revision, 3, "expansion bumps revision");

    engine.setOpacity(mask.id, 0.5);
    assertEqual(engine.getMask(mask.id)?.revision, 4, "opacity bumps revision");

    engine.updateMaskPath(mask.id, square);
    assertEqual(engine.getMask(mask.id)?.revision, 5, "path edit bumps revision");

    // Mutating an unknown id must not throw or invent a mask.
    engine.setOpacity("does-not-exist", 0.2);
    assertEqual(engine.getMask("does-not-exist"), undefined, "no phantom mask");
  }

  // --- alpha cache hit / invalidation --------------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    const mask = engine.createDrawnMask("clip-a", square);

    rasterCount = 0;
    const first = engine.getClipMaskAlpha("clip-a");
    assert(first !== null, "clip with a mask has alpha");
    assertEqual(rasterCount, 1, "first call rasterizes once");

    const second = engine.getClipMaskAlpha("clip-a");
    assertEqual(second, first, "cache hit returns the same canvas");
    assertEqual(rasterCount, 1, "cache hit does not re-rasterize");

    // Repeated frames of a static mask must stay free.
    for (let i = 0; i < 30; i++) engine.getClipMaskAlpha("clip-a", i / 30);
    assertEqual(rasterCount, 1, "static mask rasterizes once across frames");

    engine.setFeathering(mask.id, 8);
    const third = engine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 2, "mutation invalidates the cache");
    assertEqual(third, first, "invalidated entry reuses the same buffer");

    engine.resize(1280, 720);
    engine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 3, "resize invalidates the cache");
    assertEqual(
      engine.getClipMaskAlpha("clip-a")?.width,
      1280,
      "alpha raster tracks the new canvas width",
    );
  }

  // --- no masks means no alpha and no isolation ----------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    assertEqual(
      engine.getClipMaskAlpha("clip-none"),
      null,
      "clip without masks has no alpha",
    );

    // A mask on a *different* clip must not leak onto this one.
    engine.createDrawnMask("clip-other", square);
    assertEqual(
      engine.getClipMaskAlpha("clip-none"),
      null,
      "masks do not leak across clips",
    );

    clearMaskCompositorPool();
    const target = new StubCanvas(640, 360).getContext("2d") as unknown as
      CanvasRenderingContext2D;
    let drawTarget: unknown = null;
    let drawCalls = 0;
    drawClipWithMasks(
      target,
      {
        maskEngine: engine,
        clipId: "clip-none",
        canvasWidth: 640,
        canvasHeight: 360,
      },
      (ctx) => {
        drawCalls++;
        drawTarget = ctx;
      },
    );
    assertEqual(drawCalls, 1, "unmasked clip draws once");
    assertEqual(drawTarget, target, "unmasked clip draws straight to the target");
    assertEqual(
      (target as unknown as StubContext).ops.length,
      0,
      "unmasked path adds no compositing ops",
    );
  }

  // --- masked clip is isolated then cut ------------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    engine.createDrawnMask("clip-a", square);

    clearMaskCompositorPool();
    const targetCanvas = new StubCanvas(640, 360);
    const target = targetCanvas.getContext("2d") as unknown as CanvasRenderingContext2D;
    let drawTarget: unknown = null;
    drawClipWithMasks(
      target,
      {
        maskEngine: engine,
        clipId: "clip-a",
        canvasWidth: 640,
        canvasHeight: 360,
      },
      (ctx) => {
        drawTarget = ctx;
      },
    );

    assert(drawTarget !== null, "masked clip still draws");
    assert(
      drawTarget !== target,
      "masked clip draws into isolation, not onto the target",
    );

    const isolationOps = (drawTarget as unknown as StubContext).ops;
    const cut = isolationOps.find((o) => o.op === "drawImage");
    assert(cut !== undefined, "isolation buffer gets the mask composited in");

    const targetOps = (target as unknown as StubContext).ops;
    assert(
      targetOps.some((o) => o.op === "drawImage"),
      "isolated result is blitted to the target",
    );
  }

  // --- persistence round-trip ---------------------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    const a = engine.createDrawnMask("clip-a", square);
    engine.setFeathering(a.id, 6);
    engine.setOpacity(a.id, 0.4);
    engine.createShapeMask("clip-b", {
      type: "ellipse",
      cx: 0.5,
      cy: 0.5,
      rx: 0.25,
      ry: 0.25,
    });

    const saved = JSON.parse(JSON.stringify(engine.getAllMasks()));
    assertEqual(saved.length, 2, "all masks are exported");

    const restored = new MaskEngine({ width: 640, height: 360 });
    restored.loadMasks(saved);

    assertEqual(restored.getAllMasks().length, 2, "all masks are restored");
    const restoredA = restored.getMask(a.id);
    assertEqual(restoredA?.feathering, 6, "feathering survives the round-trip");
    assertEqual(restoredA?.opacity, 0.4, "opacity survives the round-trip");
    assertEqual(restoredA?.clipId, "clip-a", "clip binding survives");
    assert(restored.getClipMaskAlpha("clip-a") !== null, "restored mask rasterizes");

    // Loading a second project must not merge with the first.
    restored.loadMasks([]);
    assertEqual(restored.getAllMasks().length, 0, "loadMasks replaces, not merges");
    assertEqual(
      restored.getClipMaskAlpha("clip-a"),
      null,
      "cleared masks stop cutting",
    );

    // A mask persisted before `revision` existed must still cache correctly.
    const legacy = { ...saved[0], revision: undefined };
    const legacyEngine = new MaskEngine({ width: 640, height: 360 });
    legacyEngine.loadMasks([legacy]);
    assertEqual(
      legacyEngine.getMask(legacy.id)?.revision,
      0,
      "missing revision defaults to 0",
    );
    rasterCount = 0;
    legacyEngine.getClipMaskAlpha("clip-a");
    legacyEngine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 1, "legacy mask still hits the cache");
  }

  // --- deleting masks clears cached coverage -------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    const mask = engine.createDrawnMask("clip-a", square);
    assert(engine.getClipMaskAlpha("clip-a") !== null, "mask present");
    engine.deleteMask(mask.id);
    assertEqual(
      engine.getClipMaskAlpha("clip-a"),
      null,
      "deleted mask stops cutting the clip",
    );

    engine.createDrawnMask("clip-b", square);
    assert(engine.getClipMaskAlpha("clip-b") !== null, "second mask present");
    engine.deleteMasksForClip("clip-b");
    assertEqual(
      engine.getClipMaskAlpha("clip-b"),
      null,
      "clearing a clip stops cutting it",
    );
  }

  // --- edit hook drives undo history ---------------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    const seen: { clipId: string; masksAtNotify: number }[] = [];
    engine.setEditListener((clipId) => {
      // The host snapshots here, so it must still observe the *pre-edit* state.
      seen.push({
        clipId,
        masksAtNotify: engine.getMasksForClip(clipId).length,
      });
    });

    const mask = engine.createDrawnMask("clip-a", square);
    assertEqual(seen.length, 1, "creating a mask announces an edit");
    assertEqual(seen[0].clipId, "clip-a", "the affected clip is reported");
    assertEqual(
      seen[0].masksAtNotify,
      0,
      "listener runs before the change lands, so it sees the old state",
    );

    engine.setFeathering(mask.id, 5);
    assertEqual(seen.length, 2, "a setter announces an edit");
    assertEqual(seen[1].clipId, "clip-a", "setters resolve the clip from the mask");

    engine.setOpacity(mask.id, 0.5);
    engine.setInverted(mask.id, true);
    engine.setExpansion(mask.id, 2);
    engine.updateMaskPath(mask.id, square);
    assertEqual(seen.length, 6, "every setter announces exactly one edit");

    // Keyframe edits are edits too, and previously skipped the shared path.
    const kf = engine.addMaskKeyframe(mask.id, 0.5, square);
    assert(kf !== null, "keyframe added");
    assertEqual(seen.length, 7, "adding a keyframe announces an edit");
    engine.setKeyframeEasing(mask.id, kf!.id, "ease-in");
    assertEqual(seen.length, 8, "keyframe easing announces an edit");
    engine.removeMaskKeyframe(mask.id, kf!.id);
    assertEqual(seen.length, 9, "removing a keyframe announces an edit");

    engine.deleteMask(mask.id);
    assertEqual(seen.length, 10, "deleting a mask announces an edit");

    // A no-op on an unknown mask must not manufacture history.
    engine.setOpacity("nope", 0.1);
    assertEqual(seen.length, 10, "editing a missing mask announces nothing");

    engine.createDrawnMask("clip-b", square);
    engine.deleteMasksForClip("clip-b");
    assertEqual(seen.length, 12, "clearing a clip's masks announces an edit");

    engine.setEditListener(null);
    engine.createDrawnMask("clip-c", square);
    assertEqual(seen.length, 12, "detaching the listener stops notifications");
  }

  // --- keyframe edits invalidate the raster cache --------------------------
  {
    // Regression: keyframe mutations used to bypass the revision bump, so a
    // cached raster at the current playhead survived an edit to that keyframe.
    const engine = new MaskEngine({ width: 640, height: 360 });
    const mask = engine.createDrawnMask("clip-a", square);
    const kf = engine.addMaskKeyframe(mask.id, 0.5, square);
    const revAfterAdd = engine.getMask(mask.id)?.revision ?? 0;
    assert(revAfterAdd > 0, "adding a keyframe bumps revision");

    rasterCount = 0;
    engine.getClipMaskAlpha("clip-a", 0.5);
    assertEqual(rasterCount, 1, "first keyframed raster is built");
    engine.getClipMaskAlpha("clip-a", 0.5);
    assertEqual(rasterCount, 1, "same playhead hits the cache");

    engine.setKeyframeEasing(mask.id, kf!.id, "ease-out");
    engine.getClipMaskAlpha("clip-a", 0.5);
    assertEqual(rasterCount, 2, "editing a keyframe invalidates the same playhead");
  }

  // --- undo/redo restore path ----------------------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    let notifications = 0;
    engine.setEditListener(() => {
      notifications++;
    });

    const other = engine.createDrawnMask("clip-b", square);
    const before = engine.getMasksForClip("clip-a").map((m) => ({ ...m }));
    assertEqual(before.length, 0, "clip starts with no masks");

    const mask = engine.createDrawnMask("clip-a", square);
    engine.setFeathering(mask.id, 12);
    const after = engine.getMasksForClip("clip-a").map((m) => ({ ...m }));
    assertEqual(after.length, 1, "clip has a mask after the edit");

    const notificationsBeforeUndo = notifications;

    // Undo.
    engine.replaceMasksForClip("clip-a", before);
    assertEqual(
      engine.getMasksForClip("clip-a").length,
      0,
      "undo restores the empty state",
    );
    assertEqual(
      engine.getClipMaskAlpha("clip-a"),
      null,
      "undone mask stops cutting the clip",
    );
    assertEqual(
      notifications,
      notificationsBeforeUndo,
      "applying history records no new history",
    );

    // Redo.
    engine.replaceMasksForClip("clip-a", after);
    assertEqual(engine.getMasksForClip("clip-a").length, 1, "redo restores the mask");
    assertEqual(
      engine.getMask(mask.id)?.feathering,
      12,
      "redo restores edited properties",
    );
    assertEqual(
      notifications,
      notificationsBeforeUndo,
      "redo also records no new history",
    );

    // Other clips are untouched throughout.
    assertEqual(
      engine.getMasksForClip("clip-b").length,
      1,
      "restoring one clip leaves other clips alone",
    );
    assertEqual(engine.getMask(other.id)?.clipId, "clip-b", "other mask intact");
  }

  // --- restore invalidates cached coverage ---------------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    const mask = engine.createDrawnMask("clip-a", square);
    const withMask = engine.getMasksForClip("clip-a").map((m) => ({ ...m }));

    rasterCount = 0;
    engine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 1, "raster built once");

    engine.setFeathering(mask.id, 20);
    const feathered = engine.getMasksForClip("clip-a").map((m) => ({ ...m }));
    engine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 2, "edit rebuilds");

    // Undoing back to a shape the cache has already seen must still rebuild.
    engine.replaceMasksForClip("clip-a", withMask);
    engine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 3, "undo rebuilds rather than serving a stale raster");
    assertEqual(engine.getMask(mask.id)?.feathering, 0, "original value is back");

    engine.replaceMasksForClip("clip-a", feathered);
    engine.getClipMaskAlpha("clip-a");
    assertEqual(rasterCount, 4, "redo rebuilds too");
    assertEqual(engine.getMask(mask.id)?.feathering, 20, "redone value applied");
  }

  // --- history snapshots ignore revision -----------------------------------
  {
    // The store strips `revision` when snapshotting. Without that, dragging a
    // slider and dragging it back would still differ (revision advances every
    // mutation) and push an undo step that does nothing.
    const strip = (masks: { revision?: number }[]) =>
      JSON.stringify(masks.map(({ revision: _revision, ...rest }) => rest));

    const engine = new MaskEngine({ width: 640, height: 360 });
    const mask = engine.createDrawnMask("clip-a", square);
    engine.setFeathering(mask.id, 5);

    const before = strip(engine.getMasksForClip("clip-a"));
    engine.setFeathering(mask.id, 9);
    engine.setFeathering(mask.id, 5);
    const after = strip(engine.getMasksForClip("clip-a"));

    assertEqual(before, after, "an edit that ends where it started is not a change");
    assert(
      (engine.getMask(mask.id)?.revision ?? 0) > 1,
      "revision still advanced, it is just excluded from history",
    );

    // A real change must still register.
    engine.setFeathering(mask.id, 11);
    assert(
      strip(engine.getMasksForClip("clip-a")) !== before,
      "a genuine edit is still detected as a change",
    );
  }

  // --- a thrown listener must not break the edit ---------------------------
  {
    const engine = new MaskEngine({ width: 640, height: 360 });
    engine.setEditListener(() => {
      throw new Error("history hook exploded");
    });
    const mask = engine.createDrawnMask("clip-a", square);
    assertEqual(
      engine.getMasksForClip("clip-a").length,
      1,
      "mask is still created when the history hook throws",
    );
    engine.setFeathering(mask.id, 3);
    assertEqual(engine.getMask(mask.id)?.feathering, 3, "edit still applied");
  }

  console.log("mask-engine.test.ts: all assertions passed");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
