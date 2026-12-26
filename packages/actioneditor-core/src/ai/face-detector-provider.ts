/**
 * face-detector-provider.ts — Abstract face detection with multiple backends.
 *
 * Priority order:
 *   1. Chrome native FaceDetector API (zero dependencies, ~60fps)
 *   2. MediaPipe Face Detection WASM (~2MB lazy load, cross-browser)
 *   3. Skin-color heuristic fallback (no dependencies, low accuracy)
 *
 * The three are registered as built-ins; `registerFaceDetectorProvider` adds
 * another and `setPreferredFaceDetectorProvider` picks one by id.
 *
 * All providers return the same DetectedFace shape so callers don't need
 * to care which backend is active.
 */

import { assetUrl } from "../utils/asset-origin";
import type { DetectedFace } from "./auto-reframe-engine";
import { type FaceCut, type FaceLookOptions, findFaces } from "./face-looks";
import { createProviderRegistry, type ProviderRegistration } from "./provider-registry";

// Self-hosted MediaPipe assets (vendored by scripts/sync-extension-assets.mjs)
// so face detection doesn't depend on jsdelivr@latest / Google storage — those
// datacenter fetches break on the SaladCloud headless worker. Root-relative so
// they resolve against the app origin in both the main thread and the worker.
const MEDIAPIPE_WASM_BASE = assetUrl("/lib/mediapipe/wasm");
const MEDIAPIPE_FACE_MODEL = assetUrl("/lib/mediapipe/blaze_face_short_range.tflite");

// ─── Provider Interface ──────────────────────────────────────────────────────

export interface FaceDetectorProvider {
  readonly name: string;
  initialize(): Promise<void>;
  /** The faces in a frame, in its pixels. `options` is for a finder that looks in squares (face-looks.ts). */
  detect(frame: ImageBitmap, options?: FaceLookOptions): Promise<DetectedFace[]>;
  dispose(): void;
}

// ─── 1. Chrome Native FaceDetector ───────────────────────────────────────────

/**
 * Uses the experimental Shape Detection API (Chrome 95+).
 * Zero dependencies, hardware-accelerated on supported devices.
 */
export class NativeFaceDetectorProvider implements FaceDetectorProvider {
  readonly name = "native";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private detector: any = null;

  async initialize(): Promise<void> {
    if (!("FaceDetector" in globalThis)) {
      throw new Error("Native FaceDetector API not available");
    }
    // @ts-expect-error — FaceDetector is not in lib.dom.d.ts yet
    this.detector = new globalThis.FaceDetector({
      fastMode: true,
      maxDetectedFaces: 5,
    });
  }

  async detect(frame: ImageBitmap): Promise<DetectedFace[]> {
    if (!this.detector) return [];

    try {
      const faces = await this.detector.detect(frame);
      return faces.map(
        (face: {
          boundingBox: { x: number; y: number; width: number; height: number };
        }) => ({
          x: face.boundingBox.x,
          y: face.boundingBox.y,
          width: face.boundingBox.width,
          height: face.boundingBox.height,
          confidence: 0.9, // Native API doesn't expose confidence
        }),
      );
    } catch {
      return [];
    }
  }

  dispose(): void {
    this.detector = null;
  }
}

// ─── 2. MediaPipe Face Detection ─────────────────────────────────────────────

/** A square of the frame is shrunk to this before the model sees it; the model shrinks it on to 128. */
const CUT_PIXELS = 256;

/**
 * Uses @mediapipe/tasks-vision FaceDetector WASM module.
 * ~2MB lazy download on first initialization, works in all modern browsers.
 *
 * The model is the short-range one, so a wide shot is looked at in squares too (face-looks.ts).
 */
export class MediaPipeFaceDetectorProvider implements FaceDetectorProvider {
  readonly name = "mediapipe";
  private detector: unknown = null;
  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      const { FaceDetector, FilesetResolver } = await import(
        "@mediapipe/tasks-vision"
      );

      const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_BASE);

      this.detector = await FaceDetector.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MEDIAPIPE_FACE_MODEL,
          delegate: "GPU",
        },
        runningMode: "IMAGE",
        minDetectionConfidence: 0.5,
      });

      this.initialized = true;
    } catch (err) {
      // Try CPU delegate as fallback
      try {
        const { FaceDetector, FilesetResolver } = await import(
          "@mediapipe/tasks-vision"
        );

        const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_BASE);

        this.detector = await FaceDetector.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: MEDIAPIPE_FACE_MODEL,
            delegate: "CPU",
          },
          runningMode: "IMAGE",
          minDetectionConfidence: 0.5,
        });

        this.initialized = true;
      } catch (cpuErr) {
        throw new Error(
          `MediaPipe face detection init failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async detect(frame: ImageBitmap, options?: FaceLookOptions): Promise<DetectedFace[]> {
    if (!this.detector || !this.initialized) return [];

    try {
      return await findFaces(frame, (cut) => this.look(frame, cut), options);
    } catch {
      return [];
    }
  }

  private async look(frame: ImageBitmap, cut: FaceCut | null): Promise<DetectedFace[]> {
    if (!cut) return this.read(frame);
    const piece = await createImageBitmap(frame, cut.x, cut.y, cut.side, cut.side, {
      resizeWidth: CUT_PIXELS,
      resizeHeight: CUT_PIXELS,
      resizeQuality: "medium",
    });
    try {
      const scale = cut.side / piece.width;
      return this.read(piece).map((f) => ({
        x: cut.x + f.x * scale,
        y: cut.y + f.y * scale,
        width: f.width * scale,
        height: f.height * scale,
        confidence: f.confidence,
      }));
    } finally {
      piece.close();
    }
  }

  private read(image: ImageBitmap): DetectedFace[] {
    const mpDetector = this.detector as {
      detect(
        image: ImageBitmap,
      ): {
        detections: Array<{
          boundingBox?: {
            originX: number;
            originY: number;
            width: number;
            height: number;
          };
          categories?: Array<{ score: number }>;
        }>;
      };
    };

    return (mpDetector.detect(image).detections || [])
      .filter((d) => d.boundingBox)
      .map((d) => ({
        x: d.boundingBox!.originX,
        y: d.boundingBox!.originY,
        width: d.boundingBox!.width,
        height: d.boundingBox!.height,
        confidence: d.categories?.[0]?.score ?? 0.8,
      }));
  }

  dispose(): void {
    if (this.detector && typeof (this.detector as { close?: () => void }).close === "function") {
      (this.detector as { close: () => void }).close();
    }
    this.detector = null;
    this.initialized = false;
  }
}

// ─── 3. Fallback: Skin-Color Heuristic ───────────────────────────────────────

/**
 * The original skin-color connected-region approach from auto-reframe-engine.ts.
 * No external dependencies, works everywhere, but low accuracy — especially
 * fails on non-standard skin tones, dark lighting, or cluttered backgrounds.
 */
export class FallbackFaceDetectorProvider implements FaceDetectorProvider {
  readonly name = "fallback";
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  async initialize(): Promise<void> {
    this.canvas = new OffscreenCanvas(640, 480);
    this.ctx = this.canvas.getContext("2d");
  }

  async detect(frame: ImageBitmap): Promise<DetectedFace[]> {
    if (!this.ctx || !this.canvas) return [];

    // Downscale for performance
    const scale = Math.min(1, 640 / frame.width);
    const w = Math.round(frame.width * scale);
    const h = Math.round(frame.height * scale);
    this.canvas.width = w;
    this.canvas.height = h;
    this.ctx.drawImage(frame, 0, 0, w, h);

    const imageData = this.ctx.getImageData(0, 0, w, h);
    const regions = this.detectSkinRegions(imageData);

    if (regions.length === 0) {
      // Return a centered guess
      return [
        {
          x: frame.width * 0.3,
          y: frame.height * 0.2,
          width: frame.width * 0.4,
          height: frame.height * 0.5,
          confidence: 0.2,
        },
      ];
    }

    // Scale regions back to original dimensions
    return regions.map((r) => ({
      x: r.x / scale,
      y: r.y / scale,
      width: r.width / scale,
      height: r.height / scale,
      confidence: 0.5,
    }));
  }

  private detectSkinRegions(
    imageData: ImageData,
  ): Array<{ x: number; y: number; width: number; height: number }> {
    const { data, width, height } = imageData;
    const blockSize = 8;
    const skinMap = new Uint8Array(
      Math.ceil(width / blockSize) * Math.ceil(height / blockSize),
    );
    const gridW = Math.ceil(width / blockSize);

    // Block-level skin detection (much faster than per-pixel)
    for (let by = 0; by < height; by += blockSize) {
      for (let bx = 0; bx < width; bx += blockSize) {
        let skinPixels = 0;
        const total = Math.min(blockSize, width - bx) * Math.min(blockSize, height - by);

        for (let y = by; y < Math.min(by + blockSize, height); y += 2) {
          for (let x = bx; x < Math.min(bx + blockSize, width); x += 2) {
            const idx = (y * width + x) * 4;
            const r = data[idx],
              g = data[idx + 1],
              b = data[idx + 2];
            if (
              r > 95 && g > 40 && b > 20 &&
              Math.max(r, g, b) - Math.min(r, g, b) > 15 &&
              Math.abs(r - g) > 15 &&
              r > g && r > b &&
              !(r > 220 && g > 210 && b > 170)
            ) {
              skinPixels++;
            }
          }
        }

        if (skinPixels / (total / 4) > 0.3) {
          skinMap[Math.floor(by / blockSize) * gridW + Math.floor(bx / blockSize)] = 1;
        }
      }
    }

    // Find connected components via flood fill on block grid
    const gridH = Math.ceil(height / blockSize);
    const visited = new Uint8Array(gridW * gridH);
    const regions: Array<{ x: number; y: number; width: number; height: number }> = [];

    for (let gy = 0; gy < gridH; gy++) {
      for (let gx = 0; gx < gridW; gx++) {
        const idx = gy * gridW + gx;
        if (!skinMap[idx] || visited[idx]) continue;

        let minX = gx, maxX = gx, minY = gy, maxY = gy;
        let count = 0;
        const stack: Array<[number, number]> = [[gx, gy]];

        while (stack.length > 0) {
          const [cx, cy] = stack.pop()!;
          const cIdx = cy * gridW + cx;
          if (cx < 0 || cx >= gridW || cy < 0 || cy >= gridH) continue;
          if (visited[cIdx] || !skinMap[cIdx]) continue;

          visited[cIdx] = 1;
          count++;
          minX = Math.min(minX, cx);
          maxX = Math.max(maxX, cx);
          minY = Math.min(minY, cy);
          maxY = Math.max(maxY, cy);

          stack.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]);
        }

        if (count < 4) continue; // Too small

        const rx = minX * blockSize;
        const ry = minY * blockSize;
        const rw = (maxX - minX + 1) * blockSize;
        const rh = (maxY - minY + 1) * blockSize;
        const aspect = rw / rh;

        // Filter by face-like aspect ratio
        if (aspect > 0.4 && aspect < 2.5 && rw > width * 0.04 && rh > height * 0.04) {
          regions.push({ x: rx, y: ry, width: rw, height: rh });
        }
      }
    }

    return regions.slice(0, 5);
  }

  dispose(): void {
    this.canvas = null;
    this.ctx = null;
  }
}

// ─── Registry ───────────────────────────────────────────────────────────────

export type FaceDetectorRegistration = ProviderRegistration<FaceDetectorProvider>;

/**
 * Built-in priorities: native 300, MediaPipe 200, the skin-color heuristic 0.
 * A provider registered above 300 is tried before all of them; one between 0
 * and 200 only replaces the heuristic.
 */
export const FACE_DETECTOR_PRIORITY = { native: 300, mediapipe: 200, fallback: 0 } as const;

const faceDetectors = createProviderRegistry<FaceDetectorProvider>("FaceDetector");

faceDetectors.register({
  id: "native",
  label: "Chrome FaceDetector",
  priority: FACE_DETECTOR_PRIORITY.native,
  isAvailable: () => "FaceDetector" in globalThis,
  create: () => new NativeFaceDetectorProvider(),
});
faceDetectors.register({
  id: "mediapipe",
  label: "MediaPipe face detection",
  priority: FACE_DETECTOR_PRIORITY.mediapipe,
  isAvailable: () => true,
  create: () => new MediaPipeFaceDetectorProvider(),
});
faceDetectors.register({
  id: "fallback",
  label: "Skin-color heuristic",
  priority: FACE_DETECTOR_PRIORITY.fallback,
  isAvailable: () => true,
  create: () => new FallbackFaceDetectorProvider(),
});

/** Add a face detector. `create()` returns it uninitialized; the factory calls `initialize()`. */
export function registerFaceDetectorProvider(entry: FaceDetectorRegistration): void {
  faceDetectors.register(entry);
}

export function unregisterFaceDetectorProvider(id: string): boolean {
  return faceDetectors.unregister(id);
}

/** Every registered face detector, in the order the factory tries them. */
export function listFaceDetectorProviders(): FaceDetectorRegistration[] {
  return faceDetectors.list();
}

/** Try this provider first; `null` goes back to priority order. */
export function setPreferredFaceDetectorProvider(id: string | null): void {
  faceDetectors.setPreferred(id);
}

export function getPreferredFaceDetectorProvider(): string | null {
  return faceDetectors.getPreferred();
}

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Create the best available face detector: the preferred provider when it
 * works here, otherwise by priority (built in: Native → MediaPipe → Fallback).
 */
export async function createFaceDetector(): Promise<FaceDetectorProvider> {
  const { id, provider } = await faceDetectors.select((p) => p.initialize());
  if (id === "fallback") console.warn("[FaceDetector] Falling back to skin-color heuristic");
  else console.log(`[FaceDetector] Using ${faceDetectors.get(id)?.label ?? id}`);
  return provider;
}
