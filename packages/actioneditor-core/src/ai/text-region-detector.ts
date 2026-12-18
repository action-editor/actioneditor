/**
 * Text Region Detector — Edge-density heuristic for detecting baked-in text
 * overlays in video frames.
 *
 * Uses Sobel edge detection + grid-based density analysis to find regions with
 * high horizontal edge concentration (characteristic of text). Conservative
 * settings minimise false positives on logos, graphics, and scene edges.
 *
 * No cloud APIs — runs entirely on OffscreenCanvas pixel data.
 */

export interface TextRegion {
  /** Bounding box in pixel coordinates relative to the source frame */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 0-1 confidence score based on edge density and region shape */
  confidence: number;
  /** Frame index where this region was detected */
  frameIndex: number;
  /** Same box across many index stills: set or backdrop text, not an overlay */
  persistent?: boolean;
}

export interface TextDetectionResult {
  /** All detected text regions across sampled frames */
  regions: TextRegion[];
  /** Time ranges where text is present, with consolidated regions */
  textTimeRanges: Array<{
    startTime: number;
    endTime: number;
    regions: TextRegion[];
  }>;
}

export interface TextDetectorOptions {
  /** Horizontal grid divisions (default: 32) */
  gridCols?: number;
  /** Vertical grid divisions (default: 18) */
  gridRows?: number;
  /** Min edge density (0-1) to flag a cell as text candidate (default: 0.28) */
  edgeThreshold?: number;
  /** Min region width as fraction of frame width (default: 0.20) */
  minRegionWidth?: number;
  /** Max gap (in grid cells) between adjacent text cells to merge (default: 2) */
  mergeDistance?: number;
  /** Min confidence (0-1) to accept a detected region (default: 0.45) */
  minConfidence?: number;
}

const DEFAULT_OPTIONS: Required<TextDetectorOptions> = {
  gridCols: 32,
  gridRows: 18,
  edgeThreshold: 0.28,
  minRegionWidth: 0.20,
  mergeDistance: 2,
  minConfidence: 0.45,
};

export class TextRegionDetector {
  private canvas: OffscreenCanvas;
  private ctx: OffscreenCanvasRenderingContext2D;
  private options: Required<TextDetectorOptions>;

  constructor(options?: TextDetectorOptions) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    // Small working canvas — we downsample frames for performance
    this.canvas = new OffscreenCanvas(640, 360);
    this.ctx = this.canvas.getContext("2d", {
      willReadFrequently: true,
    }) as OffscreenCanvasRenderingContext2D;
  }

  /**
   * Detect text-like regions in a single video frame.
   *
   * @param frame - Source frame bitmap
   * @param frameIndex - Index for tagging results
   * @returns Array of detected text regions (may be empty)
   */
  detectTextRegions(frame: ImageBitmap, frameIndex: number = 0): TextRegion[] {
    const { gridCols, gridRows, edgeThreshold, minRegionWidth, mergeDistance, minConfidence } =
      this.options;

    // Downsample to working resolution for speed
    const w = this.canvas.width;
    const h = this.canvas.height;
    this.ctx.drawImage(frame, 0, 0, w, h);
    const imageData = this.ctx.getImageData(0, 0, w, h);

    // Step 1: Convert to grayscale
    const gray = this.toGrayscale(imageData);

    // Step 2: Sobel horizontal edge detection
    const edges = this.sobelHorizontal(gray, w, h);

    // Step 3: Compute edge density per grid cell
    const cellW = w / gridCols;
    const cellH = h / gridRows;
    const densityGrid: number[][] = [];

    for (let row = 0; row < gridRows; row++) {
      densityGrid[row] = [];
      for (let col = 0; col < gridCols; col++) {
        const startX = Math.floor(col * cellW);
        const startY = Math.floor(row * cellH);
        const endX = Math.floor((col + 1) * cellW);
        const endY = Math.floor((row + 1) * cellH);

        let sum = 0;
        let count = 0;
        for (let y = startY; y < endY && y < h; y++) {
          for (let x = startX; x < endX && x < w; x++) {
            sum += edges[y * w + x];
            count++;
          }
        }
        densityGrid[row][col] = count > 0 ? sum / count / 255 : 0;
      }
    }

    // Step 4: Threshold → binary text candidate grid
    const textGrid: boolean[][] = [];
    for (let row = 0; row < gridRows; row++) {
      textGrid[row] = [];
      for (let col = 0; col < gridCols; col++) {
        textGrid[row][col] = densityGrid[row][col] > edgeThreshold;
      }
    }

    // Step 5: Cluster adjacent text cells into bounding rectangles
    const clusters = this.clusterCells(textGrid, gridRows, gridCols, mergeDistance);

    // Step 6: Convert grid-space clusters to pixel-space regions
    // Scale factors from working resolution back to source frame
    const scaleX = frame.width / w;
    const scaleY = frame.height / h;

    const regions: TextRegion[] = [];
    for (const cluster of clusters) {
      const px = Math.round(cluster.minCol * cellW * scaleX);
      const py = Math.round(cluster.minRow * cellH * scaleY);
      const pw = Math.round(
        (cluster.maxCol - cluster.minCol + 1) * cellW * scaleX,
      );
      const ph = Math.round(
        (cluster.maxRow - cluster.minRow + 1) * cellH * scaleY,
      );

      // Filter: minimum width
      if (pw < frame.width * minRegionWidth) continue;

      // Filter: aspect ratio — text regions are typically much wider than tall
      const ar = pw / ph;
      if (ar < 2.5) continue; // Skip tall/square regions (likely scene edges, not text)

      // Confidence based on average density in the cluster
      let totalDensity = 0;
      let cellCount = 0;
      for (let r = cluster.minRow; r <= cluster.maxRow; r++) {
        for (let c = cluster.minCol; c <= cluster.maxCol; c++) {
          if (textGrid[r][c]) {
            totalDensity += densityGrid[r][c];
            cellCount++;
          }
        }
      }
      const avgDensity = cellCount > 0 ? totalDensity / cellCount : 0;
      // Map density to confidence: threshold..0.6 → 0.3..1.0
      const confidence = Math.min(
        1,
        0.3 + ((avgDensity - edgeThreshold) / (0.6 - edgeThreshold)) * 0.7,
      );

      // Filter: minimum confidence — reject weak detections
      if (confidence < minConfidence) continue;

      regions.push({
        x: px,
        y: py,
        width: pw,
        height: ph,
        confidence,
        frameIndex,
      });
    }

    return regions;
  }

  /**
   * Consolidate per-frame text detections into time ranges.
   * Merges detections from adjacent frames into continuous time ranges.
   */
  buildTextTimeline(
    detections: Map<number, TextRegion[]>,
    frameRate: number,
    sampleInterval: number = 5,
  ): TextDetectionResult {
    const allRegions: TextRegion[] = [];
    const sortedFrames = [...detections.keys()].sort((a, b) => a - b);

    for (const frameIdx of sortedFrames) {
      allRegions.push(...detections.get(frameIdx)!);
    }

    // Build time ranges by merging adjacent frame indices
    const textTimeRanges: TextDetectionResult["textTimeRanges"] = [];
    let currentRange: (typeof textTimeRanges)[0] | null = null;

    for (const frameIdx of sortedFrames) {
      const regions = detections.get(frameIdx)!;
      const time = frameIdx / frameRate;
      // Allow merging across gaps of up to 2 × sampleInterval frames
      const maxGap = (sampleInterval * 2 + 1) / frameRate;

      if (
        currentRange &&
        time - currentRange.endTime <= maxGap &&
        this.regionsOverlap(currentRange.regions, regions)
      ) {
        // Extend current range
        currentRange.endTime = time + sampleInterval / frameRate;
        // Merge regions (keep the largest bounding box)
        currentRange.regions = this.mergeRegionSets(
          currentRange.regions,
          regions,
        );
      } else {
        // Start new range
        if (currentRange) textTimeRanges.push(currentRange);
        currentRange = {
          startTime: time,
          endTime: time + sampleInterval / frameRate,
          regions: [...regions],
        };
      }
    }
    if (currentRange) textTimeRanges.push(currentRange);

    // Filter out very short text ranges — real text overlays persist for at
    // least ~0.5s. Single-frame detections are likely scene-edge false positives.
    const MIN_TEXT_DURATION = 0.5;
    const filteredRanges = textTimeRanges.filter(
      (r) => (r.endTime - r.startTime) >= MIN_TEXT_DURATION,
    );

    return { regions: allRegions, textTimeRanges: filteredRanges };
  }

  // ── Private helpers ──────────────────────────────────────────────────

  private toGrayscale(imageData: ImageData): Uint8Array {
    const { data, width, height } = imageData;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const idx = i * 4;
      // Luminance formula
      gray[i] = Math.round(
        0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2],
      );
    }
    return gray;
  }

  /**
   * Sobel horizontal edge detection — emphasises horizontal text lines.
   * Returns magnitude array (0-255).
   */
  private sobelHorizontal(
    gray: Uint8Array,
    width: number,
    height: number,
  ): Uint8Array {
    const edges = new Uint8Array(width * height);
    // Sobel horizontal kernel:
    //  -1 -2 -1
    //   0  0  0
    //   1  2  1
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const g =
          -gray[(y - 1) * width + (x - 1)] -
          2 * gray[(y - 1) * width + x] -
          gray[(y - 1) * width + (x + 1)] +
          gray[(y + 1) * width + (x - 1)] +
          2 * gray[(y + 1) * width + x] +
          gray[(y + 1) * width + (x + 1)];
        edges[y * width + x] = Math.min(255, Math.abs(g));
      }
    }
    return edges;
  }

  /**
   * Cluster adjacent true cells in the grid into bounding rectangles.
   * Uses flood fill with a merge distance tolerance.
   */
  private clusterCells(
    grid: boolean[][],
    rows: number,
    cols: number,
    mergeDistance: number,
  ): Array<{
    minRow: number;
    maxRow: number;
    minCol: number;
    maxCol: number;
  }> {
    const visited = Array.from({ length: rows }, () => new Array(cols).fill(false));
    const clusters: Array<{
      minRow: number;
      maxRow: number;
      minCol: number;
      maxCol: number;
    }> = [];

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        if (!grid[row][col] || visited[row][col]) continue;

        // Flood fill from this cell
        let minRow = row,
          maxRow = row,
          minCol = col,
          maxCol = col;
        const stack: Array<[number, number]> = [[row, col]];

        while (stack.length > 0) {
          const [r, c] = stack.pop()!;
          if (r < 0 || r >= rows || c < 0 || c >= cols) continue;
          if (visited[r][c]) continue;

          // Check if this cell or any cell within merge distance is a text cell
          let hasTextNeighbor = grid[r][c];
          if (!hasTextNeighbor) {
            for (let dr = -mergeDistance; dr <= mergeDistance && !hasTextNeighbor; dr++) {
              for (let dc = -mergeDistance; dc <= mergeDistance && !hasTextNeighbor; dc++) {
                const nr = r + dr;
                const nc = c + dc;
                if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && grid[nr][nc]) {
                  hasTextNeighbor = true;
                }
              }
            }
          }

          if (!hasTextNeighbor) continue;

          visited[r][c] = true;
          minRow = Math.min(minRow, r);
          maxRow = Math.max(maxRow, r);
          minCol = Math.min(minCol, c);
          maxCol = Math.max(maxCol, c);

          // Explore neighbors within merge distance
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              if (dr === 0 && dc === 0) continue;
              stack.push([r + dr, c + dc]);
            }
          }
        }

        // Only keep clusters that span multiple cells
        if (maxCol - minCol >= 2) {
          clusters.push({ minRow, maxRow, minCol, maxCol });
        }
      }
    }

    return clusters;
  }

  /**
   * Check if two sets of regions spatially overlap (similar vertical position).
   */
  private regionsOverlap(a: TextRegion[], b: TextRegion[]): boolean {
    for (const ra of a) {
      for (const rb of b) {
        const overlapY =
          ra.y < rb.y + rb.height && ra.y + ra.height > rb.y;
        if (overlapY) return true;
      }
    }
    return false;
  }

  /**
   * Merge two region sets by expanding bounding boxes of overlapping regions.
   */
  private mergeRegionSets(
    existing: TextRegion[],
    incoming: TextRegion[],
  ): TextRegion[] {
    const merged = [...existing];
    for (const inc of incoming) {
      let wasMerged = false;
      for (let i = 0; i < merged.length; i++) {
        const ex = merged[i];
        // Check vertical overlap
        if (ex.y < inc.y + inc.height && ex.y + ex.height > inc.y) {
          // Expand bounding box
          const newX = Math.min(ex.x, inc.x);
          const newY = Math.min(ex.y, inc.y);
          merged[i] = {
            x: newX,
            y: newY,
            width: Math.max(ex.x + ex.width, inc.x + inc.width) - newX,
            height: Math.max(ex.y + ex.height, inc.y + inc.height) - newY,
            confidence: Math.max(ex.confidence, inc.confidence),
            frameIndex: inc.frameIndex,
          };
          wasMerged = true;
          break;
        }
      }
      if (!wasMerged) {
        merged.push(inc);
      }
    }
    return merged;
  }

  dispose(): void {
    // Nothing to dispose — OffscreenCanvas is GC'd
  }
}
