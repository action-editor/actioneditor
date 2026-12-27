/**
 * A shape is a square stretched to its box, and what is drawn on that square is stretched with it.
 * These two keep a rounded corner round and an outline as wide at the sides as at the top.
 */

type Stretch = { readonly x: number; readonly y: number };

/** `roundRect` radii for corners of `radius` canvas pixels, on a square whose half side is `half`. */
export function cornerRadii(radius: number, scale: Stretch, half: number): (number | DOMPointInit)[] {
  const x = Math.abs(scale.x);
  const y = Math.abs(scale.y);
  // A shape that keeps its proportions has always had its corners scaled with it.
  return x && y && Math.abs(x - y) > 0.001 ? [{ x: radius / x, y: radius / y }] : [Math.min(radius, half)];
}

/** Take the stretch off the pen, once the shape's path is made and before `stroke()`. */
export function evenPen(ctx: Pick<CanvasTransform, "scale">, scale: Stretch): void {
  if (scale.x && scale.y) ctx.scale(1 / scale.x, 1 / scale.y);
}
