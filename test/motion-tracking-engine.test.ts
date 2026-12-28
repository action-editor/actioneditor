/**
 * motion-tracking-engine.test.ts — The engine drives real optical flow.
 *
 * Frames are synthesised with a known motion, so an assertion can say "the
 * engine recovered the motion that was actually there" rather than "the engine
 * produced numbers". The previous implementation would have passed the latter
 * kind of test while tracking nothing at all.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { findFaces } from "../packages/actioneditor-core/src/ai/face-looks";
import {
  MotionTrackingEngine,
  type FramePixels,
  type TrackedFaceBox,
  type TrackingFrameSource,
} from "../packages/actioneditor-core/src/video/motion-tracking-engine";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), "utf8");

const WIDTH = 200;
const HEIGHT = 160;

/** Non-repeating blobs, so a displacement has exactly one good match. */
function intensity(x: number, y: number): number {
  let value = 24;
  let seed = 1;
  for (let i = 0; i < 40; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const bx = (seed % 1000) / 1000;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const by = (seed % 1000) / 1000;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const amp = 90 + (seed % 120);
    const cx = bx * WIDTH;
    const cy = by * HEIGHT;
    const d2 = (x - cx) ** 2 + (y - cy) ** 2;
    value += amp * Math.exp(-d2 / 90);
  }
  return Math.min(255, value);
}

/** Renders the scene translated by (dx, dy), i.e. content moves by +dx/+dy. */
function frameAt(dx: number, dy: number): FramePixels {
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const v = intensity(x - dx, y - dy);
      const i = (y * WIDTH + x) * 4;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  return { data, width: WIDTH, height: HEIGHT };
}

/** A frame source whose content drifts by a fixed amount per frame. */
function driftingSource(
  perFrame: { dx: number; dy: number },
  frameCount: number,
): TrackingFrameSource & { requested: number[] } {
  const requested: number[] = [];
  return {
    requested,
    async getFrame(frameIndex: number) {
      requested.push(frameIndex);
      if (frameIndex >= frameCount) return null;
      return frameAt(perFrame.dx * frameIndex, perFrame.dy * frameIndex);
    },
  };
}

async function settle(
  engine: MotionTrackingEngine,
  jobId: string,
): Promise<void> {
  for (let i = 0; i < 20000; i++) {
    const job = engine.getTrackingJob(jobId);
    if (!job) return;
    if (
      job.status === "completed" ||
      job.status === "failed" ||
      job.status === "cancelled"
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("tracking job never settled");
}

async function run(): Promise<void> {
  // ── The simulation is gone ─────────────────────────────────────────────────
  {
    const source = read(
      "packages/actioneditor-core/src/video/motion-tracking-engine.ts",
    );
    assert.ok(
      !source.includes("simulateTracking"),
      "simulateTracking must be gone: it invented a sine wave and reported it as tracking data.",
    );
    // A random ID is fine; random numbers anywhere near a position, scale, or
    // confidence are what the fake engine used to fabricate a result.
    const randomUses = source
      .split("\n")
      .filter((line) => line.includes("Math.random"));
    assert.equal(randomUses.length, 1, randomUses.join("\n"));
    assert.ok(
      randomUses[0].includes("toString(36)"),
      "Math.random may only be used to mint an id.",
    );
    assert.ok(
      source.includes('from "./optical-flow"'),
      "The engine must use the real optical flow implementation.",
    );
  }

  // ── No frames means failure, not fabrication ───────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const job = await engine.startTracking(
      "clip-1",
      { x: 10, y: 10, width: 40, height: 40 },
      { endFrame: 10 },
    );
    await settle(engine, job.id);
    const settled = engine.getTrackingJob(job.id)!;
    assert.equal(
      settled.status,
      "failed",
      "Tracking without a frame source must fail rather than invent motion.",
    );
    assert.match(settled.error ?? "", /frame/i);
    assert.equal(
      engine.getTrackingDataForClip("clip-1").length,
      0,
      "A failed job must not leave tracking data behind.",
    );
  }

  // ── Face algorithm needs a detector ───────────────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const job = await engine.startTracking(
      "clip-1",
      { x: 10, y: 10, width: 40, height: 40 },
      {
        algorithm: "face",
        endFrame: 5,
        frameSource: driftingSource({ dx: 1, dy: 0 }, 6),
      },
    );
    await settle(engine, job.id);
    assert.equal(engine.getTrackingJob(job.id)!.status, "failed");
    assert.match(engine.getTrackingJob(job.id)!.error ?? "", /detector/i);
  }

  // ── A path keeps what it was measured on, through a save ───────────────────
  {
    const source = { inPoint: 12.5, width: WIDTH, height: HEIGHT };
    const engine = new MotionTrackingEngine();
    const job = await engine.startTracking(
      "clip-1",
      { x: 60, y: 50, width: 60, height: 50 },
      { endFrame: 6, frameSource: driftingSource({ dx: 1, dy: 0 }, 6), source },
    );
    await settle(engine, job.id);
    assert.deepEqual(engine.getTrackingDataForClip("clip-1")[0]?.source, source);
    const reopened = new MotionTrackingEngine();
    reopened.loadState(JSON.parse(JSON.stringify(engine.serializeState())));
    assert.deepEqual(reopened.getTrackingDataForClip("clip-1")[0]?.source, source);
  }

  // ── An empty range is rejected ────────────────────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const job = await engine.startTracking(
      "clip-1",
      { x: 10, y: 10, width: 40, height: 40 },
      {
        startFrame: 10,
        endFrame: 10,
        frameSource: driftingSource({ dx: 1, dy: 0 }, 30),
      },
    );
    await settle(engine, job.id);
    assert.equal(engine.getTrackingJob(job.id)!.status, "failed");
    assert.match(engine.getTrackingJob(job.id)!.error ?? "", /empty/i);
  }

  // ── Recovers a known translation ──────────────────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const frames = 12;
    const job = await engine.startTracking(
      "clip-move",
      { x: 60, y: 50, width: 60, height: 50 },
      {
        endFrame: frames - 1,
        frameSource: driftingSource({ dx: 2, dy: 1 }, frames),
      },
    );
    await settle(engine, job.id);
    const settled = engine.getTrackingJob(job.id)!;
    assert.equal(settled.status, "completed", settled.error ?? "");
    assert.equal(settled.progress, 100);

    const data = engine.getTrackingDataForClip("clip-move")[0];
    assert.ok(data, "A completed job must store tracking data.");
    assert.equal(data.keyframes.length, frames);
    assert.equal(data.algorithm, "optical-flow");

    // Frame 0 is the region centre by definition.
    assert.equal(data.keyframes[0].position.x, 90);
    assert.equal(data.keyframes[0].position.y, 75);

    // Every later frame must sit where the content actually moved to.
    for (let i = 1; i < frames; i++) {
      const kf = data.keyframes[i];
      assert.equal(kf.frame, i);
      assert.ok(
        Math.abs(kf.position.x - (90 + 2 * i)) < 1.0,
        `frame ${i}: x was ${kf.position.x}, expected ~${90 + 2 * i}`,
      );
      assert.ok(
        Math.abs(kf.position.y - (75 + 1 * i)) < 1.0,
        `frame ${i}: y was ${kf.position.y}, expected ~${75 + i}`,
      );
    }

    // Static content must not manufacture scale or rotation.
    const last = data.keyframes[frames - 1];
    assert.ok(
      Math.abs(last.scale - 1) < 0.05,
      `pure translation must not report scale drift (got ${last.scale})`,
    );
    assert.ok(
      Math.abs(last.rotation) < 0.05,
      `pure translation must not report rotation (got ${last.rotation})`,
    );

    assert.ok(
      data.confidence.every((c) => c > 0.5),
      "Clean synthetic motion should track confidently.",
    );
    assert.equal(
      data.lostFrames.length,
      0,
      "Nothing should be reported lost on clean motion.",
    );
  }

  // ── A flat region is refused up front ─────────────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const flat: TrackingFrameSource = {
      async getFrame() {
        const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4).fill(128);
        for (let i = 3; i < data.length; i += 4) data[i] = 255;
        return { data, width: WIDTH, height: HEIGHT };
      },
    };
    const job = await engine.startTracking(
      "clip-flat",
      { x: 40, y: 40, width: 60, height: 60 },
      { endFrame: 5, frameSource: flat },
    );
    await settle(engine, job.id);
    const settled = engine.getTrackingJob(job.id)!;
    assert.equal(
      settled.status,
      "failed",
      "A featureless region cannot be tracked and must say so.",
    );
    assert.match(settled.error ?? "", /texture|detail|contrast/i);
  }

  // ── Running out of frames keeps the partial track ─────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const available = 6;
    const job = await engine.startTracking(
      "clip-short",
      { x: 60, y: 50, width: 60, height: 50 },
      {
        endFrame: 40,
        frameSource: driftingSource({ dx: 1, dy: 0 }, available),
      },
    );
    await settle(engine, job.id);
    const settled = engine.getTrackingJob(job.id)!;
    assert.equal(settled.status, "completed", settled.error ?? "");
    const data = engine.getTrackingDataForClip("clip-short")[0];
    assert.equal(
      data.keyframes.length,
      available,
      "A short clip should yield the frames it has, not fail.",
    );
  }

  // ── Cancellation stops the loop and stores nothing ────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const job = await engine.startTracking(
      "clip-cancel",
      { x: 60, y: 50, width: 60, height: 50 },
      { endFrame: 400, frameSource: driftingSource({ dx: 1, dy: 0 }, 500) },
    );
    await new Promise((r) => setTimeout(r, 30));
    engine.cancelTracking(job.id);
    await settle(engine, job.id);
    assert.equal(engine.getTrackingJob(job.id)!.status, "cancelled");
    assert.equal(
      engine.getTrackingDataForClip("clip-cancel").length,
      0,
      "A cancelled job must not store a half-finished path.",
    );
  }

  // ── Progress is reported and reaches 100 ──────────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const seen: number[] = [];
    const off = engine.onTrackingProgress((p) => seen.push(p));
    const job = await engine.startTracking(
      "clip-progress",
      { x: 60, y: 50, width: 60, height: 50 },
      { endFrame: 7, frameSource: driftingSource({ dx: 1, dy: 0 }, 8) },
    );
    await settle(engine, job.id);
    off();
    assert.ok(seen.length > 0, "Progress must be reported during tracking.");
    assert.ok(
      seen.every((p, i) => i === 0 || p >= seen[i - 1]),
      "Progress must not go backwards.",
    );
    assert.ok(seen[seen.length - 1] >= 99, "Progress must finish at 100%.");
  }

  // ── Smoothing is applied to the finished path ─────────────────────────────
  {
    const engine = new MotionTrackingEngine();
    const region = { x: 60, y: 50, width: 60, height: 50 };
    const makeSource = () => driftingSource({ dx: 2, dy: 1 }, 14);

    const rawJob = await engine.startTracking("clip-raw", region, {
      endFrame: 13,
      frameSource: makeSource(),
    });
    await settle(engine, rawJob.id);
    const raw = engine.getTrackingDataForClip("clip-raw")[0];

    const smoothJob = await engine.startTracking("clip-smooth", region, {
      endFrame: 13,
      frameSource: makeSource(),
      smoothing: 3,
    });
    await settle(engine, smoothJob.id);
    const smooth = engine.getTrackingDataForClip("clip-smooth")[0];

    assert.equal(raw.keyframes.length, smooth.keyframes.length);
    // Smoothing changes the interior of a noisy path but must not change how far
    // the object travelled overall.
    const travel = (d: typeof raw) =>
      d.keyframes[d.keyframes.length - 1].position.x - d.keyframes[0].position.x;
    assert.ok(
      Math.abs(travel(raw) - travel(smooth)) < 0.6,
      "Smoothing must not shorten the tracked path.",
    );
  }

  // ── Face path: nearest detection wins, gaps are marked ────────────────────
  {
    const engine = new MotionTrackingEngine();
    const frames = 8;
    // The real face drifts right; a decoy sits far away and must never be
    // picked, and frame 4 has no detection at all.
    const detector = {
      async detectInFrame(frame: FramePixels): Promise<TrackedFaceBox[]> {
        void frame;
        const i = calls++;
        if (i === 4) return [];
        return [
          { x: 150, y: 20, width: 30, height: 30 }, // decoy, listed first
          { x: 40 + i * 3, y: 60, width: 40, height: 40 },
        ];
      },
    };
    let calls = 0;

    const job = await engine.startTracking(
      "clip-face",
      { x: 40, y: 60, width: 40, height: 40 },
      {
        algorithm: "face",
        endFrame: frames - 1,
        frameSource: driftingSource({ dx: 3, dy: 0 }, frames),
        faceDetector: detector,
      },
    );
    await settle(engine, job.id);
    const settled = engine.getTrackingJob(job.id)!;
    assert.equal(settled.status, "completed", settled.error ?? "");

    const data = engine.getTrackingDataForClip("clip-face")[0];
    assert.equal(data.algorithm, "face");
    assert.equal(data.keyframes.length, frames);

    // Frame 3 must follow the real face, not the decoy at x=165.
    assert.ok(
      Math.abs(data.keyframes[3].position.x - (40 + 3 * 3 + 20)) < 0.001,
      `face track jumped to the decoy: x=${data.keyframes[3].position.x}`,
    );
    // The frame with no detection holds position at zero confidence.
    assert.equal(data.confidence[4], 0);
    assert.deepEqual(
      data.keyframes[4].position,
      data.keyframes[3].position,
      "A frame with no detection must hold, not jump.",
    );
    assert.ok(
      data.lostFrames.includes(data.keyframes[4].frame),
      "A frame with no detection is a lost frame.",
    );
  }

  // ── Face path: nobody takes the tracked person's place while they are out of sight ──
  {
    type Person = TrackedFaceBox & { confidence: number };
    const person = (x: number, y: number, size: number): Person => ({ x, y, width: size, height: size, confidence: 0.9 });
    /** A 1080p clip at 30 frames a second, its people by frame, found as the real model finds them: a face needs 12 % of what it is shown. */
    const track = async (peopleOn: (frame: number) => Person[], frames: number) => {
      const engine = new MotionTrackingEngine();
      let at = 0;
      let looks = 0;
      const job = await engine.startTracking(
        "clip-people",
        { x: 700, y: 300, width: 240, height: 240 },
        {
          algorithm: "face",
          frameRate: 30,
          endFrame: frames - 1,
          smoothing: 0,
          frameSource: {
            async getFrame(frame: number): Promise<FramePixels> {
              at = frame;
              return { width: 1920, height: 1080, data: new Uint8ClampedArray(4) };
            },
          },
          faceDetector: {
            detectInFrame: (frame, options) =>
              findFaces(
                frame,
                (cut) => {
                  looks++;
                  const seen = cut ?? { x: 0, y: 0, side: 1920 };
                  return peopleOn(at).filter((p) => {
                    const [x, y] = [p.x + p.width / 2 - seen.x, p.y + p.height / 2 - seen.y];
                    return p.width >= 0.12 * seen.side && x > 0 && y > 0 && x < seen.side && y < seen.side;
                  });
                },
                options,
              ),
          },
        },
      );
      await settle(engine, job.id);
      assert.equal(engine.getTrackingJob(job.id)?.status, "completed", engine.getTrackingJob(job.id)?.error ?? "");
      const data = engine.getTrackingDataForClip("clip-people")[0];
      return { looks, x: (frame: number) => data.keyframes[frame].position.x, confidence: data.confidence };
    };
    const presenter = (frame: number) => person(700 + frame, 300, 240);
    const behind = person(1500, 420, 130);
    const beside = person(1300, 300, 220);
    const away = (from: number, to: number, others: Person[]) => (frame: number) =>
      frame >= from && frame <= to ? others : [presenter(frame), ...others];
    const middle = (frame: number) => 700 + frame + 120;

    const glance = await track(away(20, 20, [behind]), 50);
    assert.deepEqual([glance.x(19), glance.x(20), glance.x(21), glance.x(49)], [middle(19), middle(19), middle(21), middle(49)]);
    assert.equal(glance.confidence[20], 0, "the frame without them holds the position and says so");
    assert.ok(glance.looks <= 50 + 60, `${glance.looks} looks for 50 frames`);

    const long = await track(away(20, 99, [behind]), 110);
    assert.deepEqual([long.x(60), long.x(99), long.x(109)], [middle(19), middle(19), middle(109)], "somebody small in the background is never them");

    const pair = await track(away(20, 40, [beside]), 60);
    assert.deepEqual([pair.x(30), pair.x(40), pair.x(59)], [middle(19), middle(19), middle(59)], "nor is somebody beside them, for a moment");

    // The camera cuts: after a second the one face there is the one to follow, a wider shot's too.
    const cut = await track((frame) => (frame < 20 ? [presenter(frame)] : [person(1400, 300, 200)]), 70);
    assert.deepEqual([cut.x(40), cut.x(69)], [middle(19), 1500]);
    const wider = await track((frame) => (frame < 20 ? [person(700, 300, 500)] : [person(900, 200, 220)]), 70);
    assert.equal(wider.x(69), 1010);

    const steady = await track((frame) => [presenter(frame), behind], 90);
    assert.ok(steady.looks <= 90 + 5, `${steady.looks} looks for 90 frames with the face in sight`);
  }

  // ── The UI offers only algorithms that exist ──────────────────────────────
  {
    const section = read(
      "packages/actioneditor-editor/editor/inspector/MotionTrackingSection.tsx",
    );
    assert.ok(
      !section.includes('"correlation"') && !section.includes('id: "feature"'),
      "The panel must not offer Correlation/Feature Match: neither is implemented.",
    );
    assert.ok(
      section.includes('id: "optical-flow"') && section.includes('id: "face"'),
      "The panel should offer the two algorithms that exist.",
    );
    assert.ok(
      section.includes("smoothing,"),
      "The smoothing slider must reach the engine; it was previously ignored.",
    );
    assert.ok(
      section.includes("bridge.trackClip("),
      "The panel must go through trackClip so frames are supplied.",
    );
    assert.ok(
      !/endFrame:\s*150/.test(section) && !/frameRate:\s*30,/.test(section),
      "Frame rate and length must come from the clip, not hardcoded values.",
    );
  }

  // ── The bridge supplies frames and cleans them up ─────────────────────────
  {
    const bridge = read("packages/actioneditor-editor/bridges/motion-tracking-bridge.ts");
    assert.ok(
      bridge.includes("createClipFrameSource"),
      "The bridge must build a real frame source.",
    );
    assert.ok(
      bridge.includes("frameSource?.dispose()"),
      "A decoded video element and its blob URL must be released.",
    );
    assert.ok(
      bridge.includes("detector?.dispose()"),
      "The face detector must be released.",
    );

    const frames = read("packages/actioneditor-editor/services/motion-tracking-frames.ts");
    assert.ok(
      frames.includes("willReadFrequently"),
      "Reading a frame per seek needs the willReadFrequently hint.",
    );
    assert.ok(
      frames.includes("clip.inPoint"),
      "Frame 0 must be the clip's in-point so keyframes line up with the timeline.",
    );
    assert.ok(
      frames.includes("revokeObjectURL"),
      "The blob URL must be revoked.",
    );
    assert.ok(
      /SEEK_TIMEOUT_MS/.test(frames),
      "A stalled seek must not hang the track forever.",
    );
  }

  console.log("motion-tracking-engine: all assertions passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
