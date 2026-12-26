/**
 * Where to look for faces in a frame.
 *
 * The face model shrinks whatever it is given to 128 pixels and is made for people close to the
 * camera: in a wide shot a face of 130 pixels is ten of those, and it finds nobody. The same face
 * is found when the model is given a square of the frame at a time. So a frame is looked at whole,
 * then in squares of its short side, and, when nobody was found, in squares of half that.
 *
 * Pure: `look` does the finding, so the choice of squares and the joining are testable without a
 * browser.
 */

import type { DetectedFace } from "./auto-reframe-engine";

type FaceBox = Pick<DetectedFace, "x" | "y" | "width" | "height">;

/** What a caller wants from one frame. */
export interface FaceLookOptions {
  /**
   * Also look in the smallest squares when nobody was found. They cost about twenty looks, so a
   * caller that goes through a whole video can ask for them now and then. Default true.
   */
  far?: boolean;
  /**
   * Where one face was a moment ago. The square around it is looked at first, and a face there that
   * can be the same one is the whole answer: following a face takes one look a frame, not the frame's squares.
   */
  near?: FaceBox;
  /** With `near`: also look over the rest of the frame when it is not there. Default true. */
  elsewhere?: boolean;
}

/** A square of the frame, in the frame's pixels. */
export interface FaceCut {
  x: number;
  y: number;
  side: number;
}

/** A face this wide, as a share of the frame's long side, fills enough of the whole frame: no squares are needed. */
const CLOSE_UP_SHARE = 0.2;
/**
 * A square holds more that only looks like a face, and two people side by side can read as one wide
 * one (0.58 measured): real faces score 0.73 and more there, against 0.5 asked of the whole frame.
 */
export const CUT_MIN_SCORE = 0.7;
/** A box this close to a square's inner edge (as a share of its side) is a face cut in two: the next square has all of it. */
const EDGE_SHARE = 0.02;
/** Two boxes are one face when they share this much of the smaller one. */
const SAME_FACE_SHARE = 0.4;
/** A strip many times longer than it is high is not cut into more squares than this. */
const MAX_CUTS = 40;

function startsAlong(length: number, side: number): number[] {
  if (side >= length) return [0];
  const count = Math.ceil((length - side) / (side / 2)) + 1;
  return Array.from({ length: count }, (_, i) => Math.round((i * (length - side)) / (count - 1)));
}

/**
 * Squares of one size over a frame, each sharing half with the next: a face smaller than half a
 * square is whole in one of them. Empty when one square is the whole frame, or there would be too many.
 */
export function squaresOver(width: number, height: number, side: number): FaceCut[] {
  const s = Math.floor(side);
  if (!(s > 0) || s > width || s > height) return [];
  const xs = startsAlong(width, s);
  const ys = startsAlong(height, s);
  if (xs.length * ys.length <= 1 || xs.length * ys.length > MAX_CUTS) return [];
  return ys.flatMap((y) => xs.map((x) => ({ x, y, side: s })));
}

/** The square looked at for a face that was seen a moment ago is this many faces wide. */
const NEAR_FACES = 3;
/** A face narrower than this share of the one being followed is somebody further back: a turned head still has more. */
const SAME_WIDTH_SHARE = 0.6;

const area = (f: FaceBox) => f.width * f.height;

/** Whether two boxes lie on the same spot. */
function overlap(a: FaceBox, b: FaceBox): boolean {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 && w * h > SAME_FACE_SHARE * Math.min(area(a), area(b));
}

/** Whether a face is wide enough to be the one last seen as `before`. */
export function wideEnoughFor(face: FaceBox, before: FaceBox): boolean {
  return face.width >= before.width * SAME_WIDTH_SHARE;
}

/** The same face found in more than one square, once: the find with the best score is kept. */
export function joinFaces(found: readonly DetectedFace[]): DetectedFace[] {
  const kept: DetectedFace[] = [];
  for (const face of [...found].sort((a, b) => b.confidence - a.confidence)) {
    if (!kept.some((k) => overlap(k, face))) kept.push(face);
  }
  return kept.sort((a, b) => area(b) - area(a));
}

function squareAround(frame: { width: number; height: number }, face: FaceBox): FaceCut {
  const side = Math.min(frame.width, frame.height, Math.ceil(NEAR_FACES * Math.max(face.width, face.height)));
  const start = (middle: number, length: number) => Math.round(Math.min(Math.max(0, middle - side / 2), length - side));
  return { x: start(face.x + face.width / 2, frame.width), y: start(face.y + face.height / 2, frame.height), side };
}

function wholeIn(cut: FaceCut, frame: { width: number; height: number }, face: DetectedFace): boolean {
  const margin = cut.side * EDGE_SHARE;
  const right = cut.x + cut.side;
  const bottom = cut.y + cut.side;
  if (cut.x > 0 && face.x < cut.x + margin) return false;
  if (cut.y > 0 && face.y < cut.y + margin) return false;
  if (right < frame.width && face.x + face.width > right - margin) return false;
  return !(bottom < frame.height && face.y + face.height > bottom - margin);
}

/**
 * The faces in a frame. `look` finds them in one square, or in the whole frame when it is given
 * none, and answers in the frame's pixels.
 */
export async function findFaces(
  frame: { width: number; height: number },
  look: (cut: FaceCut | null) => Promise<DetectedFace[]> | DetectedFace[],
  options?: FaceLookOptions,
): Promise<DetectedFace[]> {
  const near = options?.near;
  if (near) {
    const cut = squareAround(frame, near);
    // On the very spot a doubtful find is the same face with its head turned.
    const there = (await look(cut)).filter((f) => wideEnoughFor(f, near) && wholeIn(cut, frame, f) && (f.confidence >= CUT_MIN_SCORE || overlap(f, near)));
    if (there.length > 0 || options.elsewhere === false) return joinFaces(there);
  }

  const whole = await look(null);
  const longSide = Math.max(frame.width, frame.height);
  if (whole.some((f) => f.width >= longSide * CLOSE_UP_SHARE)) return whole;

  const shortSide = Math.min(frame.width, frame.height);
  const inSquares = async (side: number) => {
    const faces: DetectedFace[] = [];
    for (const cut of squaresOver(frame.width, frame.height, side)) {
      for (const face of await look(cut)) {
        if (face.confidence >= CUT_MIN_SCORE && wholeIn(cut, frame, face)) faces.push(face);
      }
    }
    return faces;
  };

  const found = joinFaces([...whole, ...(await inSquares(shortSide))]);
  if (found.length > 0 || options?.far === false) return found;
  return joinFaces(await inSquares(shortSide / 2));
}
