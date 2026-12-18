/**
 * The cross-clip transitions the editor ships with, as registry descriptors.
 *
 * Each `render` is the body of what used to be a `case` in
 * `TransitionEngine.renderTransition` plus the private method it called, with
 * `this.width` / `this.height` read from the context instead. The draw calls
 * and their order are unchanged: `test/transition-registry.test.ts` compares
 * them with a recording taken before the move.
 *
 * The order of the list is the order the picker shows.
 *
 * Part of the transitions seam: the header of transition-registry.ts says
 * what else changes when this list does (`TransitionType`, the MCP enum, the
 * inspector's switches, the bridge's two sets, the recording).
 */

import type { TransitionType } from "../types/effects";
import type { TransitionDescriptor, TransitionRenderContext } from "./transition-registry";

type Ctx2D = TransitionRenderContext["ctx"];

function renderCrossfade({ ctx, from, to, progress, width, height }: TransitionRenderContext): void {
  // Draw outgoing frame with decreasing opacity
  ctx.globalAlpha = 1 - progress;
  ctx.drawImage(from, 0, 0, width, height);

  // Draw incoming frame with increasing opacity
  ctx.globalAlpha = progress;
  ctx.drawImage(to, 0, 0, width, height);
  ctx.globalAlpha = 1;
}

function renderDipToColor(
  { ctx, from, to, progress, width, height }: TransitionRenderContext,
  color: "black" | "white",
  holdDuration: number,
): void {
  // Total transition: fade out -> hold -> fade in
  const totalPhases = 2 + holdDuration;
  const fadeOutEnd = 1 / totalPhases;
  const holdEnd = (1 + holdDuration) / totalPhases;

  if (progress < fadeOutEnd) {
    // Fade out phase
    const fadeProgress = progress / fadeOutEnd;
    ctx.drawImage(from, 0, 0, width, height);
    ctx.fillStyle = color;
    ctx.globalAlpha = fadeProgress;
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = 1;
  } else if (progress < holdEnd) {
    // Hold phase - solid color
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
  } else {
    // Fade in phase
    const fadeProgress = (progress - holdEnd) / (1 - holdEnd);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = fadeProgress;
    ctx.drawImage(to, 0, 0, width, height);
    ctx.globalAlpha = 1;
  }
}

/**
 * Clip to the part of the frame the incoming clip has reached: a rectangle
 * that is empty at progress 0 and the whole frame at 1.
 */
function wipeClip(ctx: Ctx2D, x: number, y: number, width: number, height: number): void {
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
}

/** The same, behind a diagonal edge that crosses from the top left to the bottom right. */
function diagonalWipeClip(ctx: Ctx2D, width: number, height: number, progress: number): void {
  const offset = (width + height) * progress;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(offset, 0);
  ctx.lineTo(offset - height, height);
  ctx.lineTo(0, height);
  ctx.closePath();
  ctx.clip();
}

function renderWipe(
  { ctx, from, to, progress, width, height }: TransitionRenderContext,
  direction: string,
  softness: number,
): void {
  // Draw outgoing frame as base
  ctx.drawImage(from, 0, 0, width, height);
  ctx.save();

  const softPixels = softness * Math.max(width, height) * 0.1;

  // The direction names the edge the incoming clip grows from. Each is empty at
  // progress 0 and the whole frame at 1. (Before 2026-12: "left", "up" and
  // "diagonal" started on the whole incoming frame and shrank, and "down"
  // clipped to nothing.)
  switch (direction) {
    case "right":
      wipeClip(ctx, width * (1 - progress), 0, width * progress, height);
      break;
    case "up":
      wipeClip(ctx, 0, 0, width, height * progress);
      break;
    case "down":
      wipeClip(ctx, 0, height * (1 - progress), width, height * progress);
      break;
    case "diagonal":
      diagonalWipeClip(ctx, width, height, progress);
      break;
    default:
      // "left"
      wipeClip(ctx, 0, 0, width * progress, height);
  }
  if (softness > 0 && softPixels > 0) {
    ctx.globalAlpha = 0.8; // Slight softening effect
  }

  ctx.drawImage(to, 0, 0, width, height);
  ctx.restore();
}

function renderSlide(
  { ctx, from, to, progress, width, height }: TransitionRenderContext,
  direction: string,
  pushOut: boolean,
): void {
  let outX = 0,
    outY = 0,
    inX = 0,
    inY = 0;

  switch (direction) {
    case "left":
      inX = width * (1 - progress);
      if (pushOut) outX = -width * progress;
      break;
    case "right":
      inX = -width * (1 - progress);
      if (pushOut) outX = width * progress;
      break;
    case "up":
      inY = height * (1 - progress);
      if (pushOut) outY = -height * progress;
      break;
    case "down":
      inY = -height * (1 - progress);
      if (pushOut) outY = height * progress;
      break;
  }

  // Draw outgoing frame (possibly sliding out)
  if (pushOut || progress < 1) {
    ctx.drawImage(from, outX, outY, width, height);
  }

  // Draw incoming frame sliding in
  ctx.drawImage(to, inX, inY, width, height);
}

function renderZoom(
  { ctx, from, to, progress, width, height }: TransitionRenderContext,
  scale: number,
  center: { x: number; y: number },
): void {
  // Outgoing frame zooms in and fades out
  const outScale = 1 + (scale - 1) * progress;
  const outAlpha = 1 - progress;

  // Incoming frame zooms from small to normal
  const inScale = 1 / scale + (1 - 1 / scale) * progress;
  const inAlpha = progress;
  const centerX = width * center.x;
  const centerY = height * center.y;

  // Draw outgoing with zoom
  ctx.save();
  ctx.globalAlpha = outAlpha;
  ctx.translate(centerX, centerY);
  ctx.scale(outScale, outScale);
  ctx.translate(-centerX, -centerY);
  ctx.drawImage(from, 0, 0, width, height);
  ctx.restore();

  // Draw incoming with zoom
  ctx.save();
  ctx.globalAlpha = inAlpha;
  ctx.translate(centerX, centerY);
  ctx.scale(inScale, inScale);
  ctx.translate(-centerX, -centerY);
  ctx.drawImage(to, 0, 0, width, height);
  ctx.restore();
}

/**
 * What the engine draws for a type it has no descriptor for: a crossfade.
 * That was the `default:` of the old switch, and a plugin's transition whose
 * plugin is switched off lands here.
 */
export const renderFallbackTransition: (rc: TransitionRenderContext) => void = renderCrossfade;

export const BUILT_IN_TRANSITIONS: readonly (TransitionDescriptor & { readonly id: TransitionType })[] = [
  {
    id: "crossfade",
    label: "Crossfade",
    description: "Smooth blend between clips",
    category: "basic",
    defaultDuration: 1,
    defaults: () => ({ curve: "ease" }),
    render: renderCrossfade,
  },
  {
    id: "dipToBlack",
    label: "Dip to Black",
    description: "Fade through black",
    category: "basic",
    defaultDuration: 1,
    defaults: () => ({ holdDuration: 0.1 }),
    render: (rc) => renderDipToColor(rc, "black", (rc.params.holdDuration as number) || 0),
  },
  {
    id: "dipToWhite",
    label: "Dip to White",
    description: "Fade through white",
    category: "basic",
    defaultDuration: 1,
    defaults: () => ({ holdDuration: 0.1 }),
    render: (rc) => renderDipToColor(rc, "white", (rc.params.holdDuration as number) || 0),
  },
  {
    id: "wipe",
    label: "Wipe",
    description: "Wipe from one clip to another",
    category: "motion",
    defaultDuration: 1,
    defaults: () => ({ direction: "left", softness: 0 }),
    render: (rc) =>
      renderWipe(rc, (rc.params.direction as string) || "left", (rc.params.softness as number) || 0),
  },
  {
    id: "slide",
    label: "Slide",
    description: "Slide incoming clip over outgoing",
    category: "motion",
    defaultDuration: 1,
    defaults: () => ({ direction: "left", pushOut: false }),
    render: (rc) =>
      renderSlide(rc, (rc.params.direction as string) || "left", (rc.params.pushOut as boolean) || false),
  },
  {
    id: "zoom",
    label: "Zoom",
    description: "Zoom transition between clips",
    category: "motion",
    defaultDuration: 1,
    defaults: () => ({ scale: 2, center: { x: 0.5, y: 0.5 } }),
    render: (rc) =>
      renderZoom(
        rc,
        (rc.params.scale as number) || 2,
        (rc.params.center as { x: number; y: number }) || { x: 0.5, y: 0.5 },
      ),
  },
  {
    id: "push",
    label: "Push",
    description: "Push outgoing clip with incoming",
    category: "motion",
    defaultDuration: 1,
    defaults: () => ({ direction: "left" }),
    // Push is like slide but both frames always move together
    render: (rc) => renderSlide(rc, (rc.params.direction as string) || "left", true),
  },
];
