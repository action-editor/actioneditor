/**
 * The crop window's shape arithmetic. A crop is stored in fractions of the
 * source picture, and a shape (9:16, 1:1) is in pixels, so a shape becomes a
 * ratio of fractions only together with the picture's own size: 1:1 on a
 * 16:9 picture is 0.5625 wide for every 1 high.
 */

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CropResizeHandle = "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";

/** The shapes the crop window offers, as width/height in pixels. */
export const CROP_SHAPES = [
  { label: "9:16", value: 9 / 16 },
  { label: "16:9", value: 16 / 9 },
  { label: "1:1", value: 1 },
  { label: "4:3", value: 4 / 3 },
  { label: "3:4", value: 3 / 4 },
];

export const WHOLE_PICTURE: CropRect = { x: 0, y: 0, width: 1, height: 1 };

/** The smallest side a crop may have, in fractions. */
const MIN_SIDE = 0.05;

/** A pixel shape as width/height in fractions of a `source` sized picture. */
export function aspectInFractions(
  aspect: number,
  source: { width: number; height: number },
): number {
  return (aspect * source.height) / source.width;
}

/** The largest crop of the shape inside `crop`, on the same centre. */
export function fitCropToAspect(crop: CropRect, fractionAspect: number): CropRect {
  const width = Math.min(crop.width, crop.height * fractionAspect);
  const height = width / fractionAspect;
  return {
    x: crop.x + (crop.width - width) / 2,
    y: crop.y + (crop.height - height) / 2,
    width,
    height,
  };
}

/** `area` moved so that its middle is the middle of `crop`. It may reach past the picture. */
export function centreOn(area: CropRect, crop: CropRect): CropRect {
  return {
    ...area,
    x: crop.x + (crop.width - area.width) / 2,
    y: crop.y + (crop.height - area.height) / 2,
  };
}

/** The crop is as large as one of the shapes can be in this picture, wherever it sits. */
function isLargestShape(crop: CropRect, source: { width: number; height: number }): boolean {
  return CROP_SHAPES.some(({ value }) => {
    const largest = fitCropToAspect(WHOLE_PICTURE, aspectInFractions(value, source));
    return Math.abs(largest.width - crop.width) < 0.002 && Math.abs(largest.height - crop.height) < 0.002;
  });
}

/**
 * The crop a shape button gives: the largest of that shape in `cutFrom`, on its
 * middle, inside the picture. `cutFrom` is what the person last cropped by hand
 * (or the whole picture), never what a shape button made of it: cutting one shape
 * from the last made the picture smaller with every shape tried. A crop saved
 * earlier does not say which of the two it was, so one as large as a shape can be
 * counts as a button's, cut from the whole picture.
 */
export function cropOfShape(
  cutFrom: CropRect,
  aspect: number,
  source: { width: number; height: number },
): CropRect {
  const area = isLargestShape(cutFrom, source) ? centreOn(WHOLE_PICTURE, cutFrom) : cutFrom;
  const crop = fitCropToAspect(area, aspectInFractions(aspect, source));
  return {
    ...crop,
    x: Math.max(0, Math.min(1 - crop.width, crop.x)),
    y: Math.max(0, Math.min(1 - crop.height, crop.y)),
  };
}

/**
 * Drag a handle with the shape locked. A corner keeps the opposite corner in
 * place; an edge keeps the opposite edge, and the other side grows from its
 * middle. The crop stays inside the picture and keeps its shape there.
 */
export function resizeCropLocked(
  start: CropRect,
  handle: CropResizeHandle,
  deltaX: number,
  deltaY: number,
  fractionAspect: number,
): CropRect {
  const west = handle.includes("w");
  const east = handle.includes("e");
  const north = handle.includes("n");
  const south = handle.includes("s");
  const right = start.x + start.width;
  const bottom = start.y + start.height;
  const centerX = start.x + start.width / 2;
  const centerY = start.y + start.height / 2;

  const byX = west ? -deltaX : deltaX;
  const byY = (north ? -deltaY : deltaY) * fractionAspect;
  const horizontal = west || east;
  const vertical = north || south;
  const grow = horizontal && vertical ? (byX + byY) / 2 : horizontal ? byX : byY;

  const roomX = west ? right : east ? 1 - start.x : 2 * Math.min(centerX, 1 - centerX);
  const roomY = north ? bottom : south ? 1 - start.y : 2 * Math.min(centerY, 1 - centerY);
  const maxWidth = Math.min(roomX, roomY * fractionAspect);
  const minWidth = Math.min(maxWidth, Math.max(MIN_SIDE, MIN_SIDE * fractionAspect));
  const width = Math.max(minWidth, Math.min(maxWidth, start.width + grow));
  const height = width / fractionAspect;

  return {
    x: west ? right - width : east ? start.x : centerX - width / 2,
    y: north ? bottom - height : south ? start.y : centerY - height / 2,
    width,
    height,
  };
}
