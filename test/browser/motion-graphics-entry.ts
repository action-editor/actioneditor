/**
 * Browser bundle entry for the motion-graphics pixel tests.
 *
 * Exposes the real GraphicsEngine plus the pure compile path (recipes and
 * compileMotion) so the spec draws a compiled graphic through the production
 * renderer at several times and checks that it actually enters, holds and
 * leaves. The Node suites prove the numbers; only a canvas proves the pixels.
 */
import { GraphicsEngine } from "../../packages/actioneditor-core/src/graphics/graphics-engine";
import type { GraphicClip } from "../../packages/actioneditor-core/src/graphics/types";
import { compileGraphic } from "../../lib/template/components/graphics-recipes";
import {
  compileMotion,
  type CompiledMotion,
  type MotionSpec,
} from "../../lib/template/components/motion";
import type { CompiledClip, ComponentRatio } from "../../lib/template/components/types";

const W = 320;
const H = 180;

const EASING: Record<string, string> = {
  linear: "linear",
  "ease-in": "ease-in",
  "ease-out": "ease-out",
  "ease-in-out": "ease-in-out",
  "back-out": "easeOutBack",
  "bounce-out": "easeOutBounce",
};

/** The same adaptation the editor's apply layer does for a graphics clip. */
function engineKeyframes(c: CompiledMotion, base: { x: number; y: number }) {
  const out: Array<{ id: string; time: number; property: string; value: number; easing: string }> = [];
  let n = 0;
  const push = (property: string, time: number, value: number, easing: string) =>
    out.push({ id: `motion:${property}:${n++}`, time, property, value, easing });
  for (const k of c.keyframes) {
    const easing = EASING[k.easing] ?? "ease-out";
    if (k.property === "x") push("position.x", k.time, k.value / W, easing);
    else if (k.property === "y") push("position.y", k.time, k.value / H, easing);
    else if (k.property === "scale") {
      push("scale.x", k.time, k.value * base.x, easing);
      push("scale.y", k.time, k.value * base.y, easing);
    } else if (k.property === "rotation") push("rotation", k.time, k.value, easing);
    else if (k.property === "opacity") push("opacity", k.time, Math.max(0, Math.min(1, k.value)), easing);
  }
  return out;
}

export interface MotionProbe {
  kind: string;
  clipCount: number;
  /** Coverage of the first shape piece at each sampled second. */
  samples: Array<{ t: number; coverage: number; cx: number }>;
  enterSec: number;
  exitSec: number;
  duration: number;
}

/**
 * Compile `kind` with a placeholder, put its first shape/media piece on the
 * engine with the compiled motion, and render it at several times.
 */
async function compileAndRender(
  engine: GraphicsEngine,
  kind: string,
  motion: Partial<MotionSpec> | undefined,
  ratio: ComponentRatio,
  times: number[],
): Promise<MotionProbe> {
  const scene = compileGraphic(
    { kind, values: {}, motion },
    ratio,
    { canvasWidth: W, canvasHeight: H, face: null, soundsEnabled: false },
  );
  const piece: CompiledClip | undefined = scene.clips.find(
    (c) => c.kind === "media" || c.kind === "shape" || c.kind === "video",
  );
  if (!piece) throw new Error(`${kind}: no media or shape piece`);
  const spec = piece.motion ?? {};
  const compiled = compileMotion(spec, {
    ratio,
    canvasWidth: W,
    canvasHeight: H,
    clip: { kind: "shape", start: 0.25, duration: piece.duration - 0.25, zone: piece.zone },
    face: null,
    captionBand: false,
    soundsEnabled: false,
  });
  const unit = Math.min(W, H) * 0.15;
  const base = {
    x: compiled.props.rect.width / unit,
    y: compiled.props.rect.height / unit,
  };
  const clip = engine.createShape(
    { shapeType: "rectangle", width: 100, height: 100 },
    "track-graphics",
    0,
    piece.duration,
  );
  engine.updateShapeClip(clip.id, {
    style: { fill: { type: "solid", color: "#ff5500", opacity: 1 }, stroke: { color: "#000", width: 0 } },
    transform: {
      position: {
        x: (compiled.props.rect.x + compiled.props.rect.width / 2) / W,
        y: (compiled.props.rect.y + compiled.props.rect.height / 2) / H,
      },
      scale: base,
      rotation: 0,
      anchor: { x: 0.5, y: 0.5 },
      opacity: 1,
    },
    keyframes: engineKeyframes(compiled, base),
  } as never);

  const samples: MotionProbe["samples"] = [];
  for (const t of times) {
    const live = engine.getShapeClip(clip.id) as GraphicClip | undefined;
    if (!live) throw new Error("shape vanished");
    const { canvas } = await engine.renderGraphic(live, t, W, H);
    const ctx = (canvas as OffscreenCanvas).getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    const { data } = ctx.getImageData(0, 0, W, H);
    let painted = 0;
    let sumX = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 8) {
        painted++;
        sumX += ((i - 3) / 4) % W;
      }
    }
    samples.push({ t, coverage: painted / (W * H), cx: painted ? sumX / painted / W : -1 });
  }
  return {
    kind,
    clipCount: scene.clips.length,
    samples,
    enterSec: compiled.timing.enter,
    exitSec: compiled.timing.exit,
    duration: compiled.clipDuration,
  };
}

declare global {
  interface Window {
    __motionGraphicsTest: {
      GraphicsEngine: typeof GraphicsEngine;
      compileAndRender: typeof compileAndRender;
    };
  }
}

window.__motionGraphicsTest = { GraphicsEngine, compileAndRender };
