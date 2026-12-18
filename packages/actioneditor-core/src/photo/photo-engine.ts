/**
 * photo-engine.ts — layers, the composite, and the projects themselves.
 *
 * The layer operations are pure: project in, new project out. The engine also
 * *holds* the open projects, because photo state is module-level runtime state
 * like masks or particles, and everything that persists or undoes it needs one
 * place to read. Pixels are the exception: `PhotoLayer.content` is an
 * `ImageBitmap`, so {@link PhotoEngine.serializeState} writes only
 * `contentMediaId` and the layer above is responsible for putting the pixels in
 * the blob store and handing them back on load.
 */

import { generateId } from "../utils";
import type {
  PhotoLayer,
  PhotoLayerData,
  PhotoProject,
  PhotoProjectData,
  PhotoBlendMode,
  LayerTransform,
  CreateLayerOptions,
  ReorderResult,
  CompositeOptions,
} from "./types";
import {
  DEFAULT_LAYER_TRANSFORM,
  DEFAULT_BLEND_MODE,
  DEFAULT_LAYER_OPACITY,
} from "./types";
import { getPhotoAdjustmentEngine } from "./photo-adjustments";

export interface PhotoEngineConfig {
  width?: number;
  height?: number;
}

/** A layer's pixels after its adjustments and mask, keyed by layer id. */
interface RenderedLayer {
  /** The bitmap the adjustments were computed from, so a change invalidates it. */
  source: ImageBitmap;
  /** Which adjustments produced it. */
  key: string;
  bitmap: ImageBitmap;
}

export class PhotoEngine {
  private defaultWidth: number;
  private defaultHeight: number;
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private layerCanvas: OffscreenCanvas | null = null;
  private projects: Map<string, PhotoProject> = new Map();
  private changeListeners: Set<() => void> = new Set();
  /**
   * Adjusted pixels, cached per layer. A composite runs on every repaint and an
   * adjustment chain is a full pass over the image per step, so without this a
   * two-adjustment layer re-filters the whole photo for each frame.
   */
  private rendered: Map<string, RenderedLayer> = new Map();

  constructor(config: PhotoEngineConfig = {}) {
    this.defaultWidth = config.width ?? 1920;
    this.defaultHeight = config.height ?? 1080;
  }

  // ── The open projects ──────────────────────────────────────────────────────

  /**
   * Subscribe to project changes, returning an unsubscribe. Fired by
   * {@link PhotoEngine.setProject}, so an edit made from anywhere reaches undo
   * and auto-save.
   */
  onStateChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch {
        // A broken history hook must never break the edit itself.
      }
    }
  }

  getProject(projectId: string): PhotoProject | null {
    return this.projects.get(projectId) ?? null;
  }

  getAllProjects(): PhotoProject[] {
    return Array.from(this.projects.values());
  }

  /** Store an edited project and announce it. */
  setProject(project: PhotoProject): PhotoProject {
    this.projects.set(project.id, project);
    this.notifyChange();
    return project;
  }

  deleteProject(projectId: string): boolean {
    const deleted = this.projects.delete(projectId);
    if (deleted) this.notifyChange();
    return deleted;
  }

  /** Every layer's pixel id, so a blob sweep knows these are still referenced. */
  contentMediaIds(): string[] {
    const ids: string[] = [];
    for (const project of this.projects.values()) {
      for (const layer of project.layers) {
        if (layer.contentMediaId) ids.push(layer.contentMediaId);
      }
    }
    return ids;
  }

  /** The open projects without their pixels; see the file header. */
  serializeState(): PhotoProjectData[] {
    return this.getAllProjects().map((project) => ({
      id: project.id,
      name: project.name,
      width: project.width,
      height: project.height,
      selectedLayerIndex: project.selectedLayerIndex,
      backgroundColor: project.backgroundColor,
      sourceMediaId: project.sourceMediaId ?? null,
      layers: project.layers.map(
        (layer): PhotoLayerData => ({
          id: layer.id,
          name: layer.name,
          type: layer.type,
          contentMediaId: layer.contentMediaId,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          visible: layer.visible,
          locked: layer.locked,
          adjustments: layer.adjustments.map((a) => ({ ...a })),
          transform: { ...layer.transform },
        }),
      ),
    }));
  }

  /**
   * Replace the open projects, on project load or undo.
   *
   * Layers come back with `content: null`; the caller resolves each
   * `contentMediaId` from the blob store and calls
   * {@link PhotoEngine.setLayerContent}. Bitmaps already held for a layer id are
   * carried over, so an undo does not blank the canvas while blobs reload.
   */
  loadState(data: readonly PhotoProjectData[] | null | undefined): void {
    const heldContent = new Map<string, ImageBitmap>();
    for (const project of this.projects.values()) {
      for (const layer of project.layers) {
        if (layer.content) heldContent.set(layer.id, layer.content);
      }
    }

    this.projects.clear();
    this.rendered.clear();

    for (const project of data ?? []) {
      this.projects.set(project.id, {
        id: project.id,
        name: project.name,
        width: project.width,
        height: project.height,
        selectedLayerIndex: project.selectedLayerIndex,
        backgroundColor: project.backgroundColor,
        sourceMediaId: project.sourceMediaId ?? null,
        layers: (project.layers ?? []).map((layer) => ({
          id: layer.id,
          name: layer.name,
          type: layer.type,
          content: heldContent.get(layer.id) ?? null,
          contentMediaId: layer.contentMediaId ?? null,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          visible: layer.visible,
          locked: layer.locked,
          mask: null,
          adjustments: (layer.adjustments ?? []).map((a) => ({ ...a })),
          transform: { ...layer.transform },
        })),
      });
    }

    this.notifyChange();
  }

  /**
   * Replace a layer's pixels — what retouching produces, and what hydration
   * hands back after a reload.
   *
   * `contentMediaId` is where those pixels live. Passing `undefined` keeps the
   * existing id, which is right for hydration and wrong for an edit: retouched
   * pixels are new pixels and need their own id, or a reload brings back the
   * unretouched original.
   */
  setLayerContent(
    project: PhotoProject,
    layerId: string,
    content: ImageBitmap | null,
    contentMediaId?: string | null,
  ): PhotoProject {
    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId
          ? {
              ...layer,
              content,
              contentMediaId:
                contentMediaId === undefined
                  ? layer.contentMediaId
                  : contentMediaId,
            }
          : layer,
      ),
    };
  }

  createProject(
    width: number = this.defaultWidth,
    height: number = this.defaultHeight,
    name: string = "Untitled",
  ): PhotoProject {
    return {
      id: generateId(),
      name,
      width,
      height,
      layers: [],
      selectedLayerIndex: -1,
      backgroundColor: "#ffffff",
    };
  }

  importPhoto(
    project: PhotoProject,
    image: ImageBitmap,
    name: string = "Background",
    contentMediaId: string | null = null,
  ): PhotoProject {
    const baseLayer = this.createLayer({
      name,
      type: "image",
      content: image,
      contentMediaId,
    });

    return {
      ...project,
      width: image.width,
      height: image.height,
      layers: [baseLayer],
      selectedLayerIndex: 0,
    };
  }

  createLayer(options: CreateLayerOptions = {}): PhotoLayer {
    return {
      id: generateId(),
      name: options.name ?? "Layer",
      type: options.type ?? "image",
      content: options.content ?? null,
      contentMediaId: options.contentMediaId ?? null,
      opacity: options.opacity ?? DEFAULT_LAYER_OPACITY,
      blendMode: options.blendMode ?? DEFAULT_BLEND_MODE,
      visible: true,
      locked: false,
      mask: null,
      adjustments: [],
      transform: { ...DEFAULT_LAYER_TRANSFORM },
    };
  }

  addLayer(
    project: PhotoProject,
    options: CreateLayerOptions = {},
  ): PhotoProject {
    const newLayer = this.createLayer(options);
    const layers = [...project.layers];
    const insertIndex = options.insertAt ?? project.selectedLayerIndex + 1;
    const clampedIndex = Math.max(0, Math.min(insertIndex, layers.length));

    layers.splice(clampedIndex, 0, newLayer);

    return {
      ...project,
      layers,
      selectedLayerIndex: clampedIndex,
    };
  }

  removeLayer(project: PhotoProject, layerId: string): PhotoProject {
    const layerIndex = project.layers.findIndex((l) => l.id === layerId);
    if (layerIndex === -1) {
      return project;
    }

    const layers = project.layers.filter((l) => l.id !== layerId);
    let selectedLayerIndex = project.selectedLayerIndex;

    // Adjust selection if needed
    if (selectedLayerIndex >= layers.length) {
      selectedLayerIndex = Math.max(0, layers.length - 1);
    } else if (selectedLayerIndex > layerIndex) {
      selectedLayerIndex--;
    }

    return {
      ...project,
      layers,
      selectedLayerIndex: layers.length > 0 ? selectedLayerIndex : -1,
    };
  }

  reorderLayers(
    project: PhotoProject,
    fromIndex: number,
    toIndex: number,
  ): ReorderResult {
    if (
      fromIndex < 0 ||
      fromIndex >= project.layers.length ||
      toIndex < 0 ||
      toIndex >= project.layers.length
    ) {
      return {
        success: false,
        layers: project.layers,
        error: "Invalid layer index",
      };
    }

    if (fromIndex === toIndex) {
      return {
        success: true,
        layers: project.layers,
      };
    }
    const layers = [...project.layers];
    const [removed] = layers.splice(fromIndex, 1);
    layers.splice(toIndex, 0, removed);

    return {
      success: true,
      layers,
    };
  }

  setLayerOpacity(
    project: PhotoProject,
    layerId: string,
    opacity: number,
  ): PhotoProject {
    const clampedOpacity = Math.max(0, Math.min(1, opacity));

    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId ? { ...layer, opacity: clampedOpacity } : layer,
      ),
    };
  }

  setLayerVisibility(
    project: PhotoProject,
    layerId: string,
    visible?: boolean,
  ): PhotoProject {
    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId
          ? { ...layer, visible: visible ?? !layer.visible }
          : layer,
      ),
    };
  }

  setLayerBlendMode(
    project: PhotoProject,
    layerId: string,
    blendMode: PhotoBlendMode,
  ): PhotoProject {
    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId ? { ...layer, blendMode } : layer,
      ),
    };
  }

  setLayerTransform(
    project: PhotoProject,
    layerId: string,
    transform: Partial<LayerTransform>,
  ): PhotoProject {
    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId
          ? { ...layer, transform: { ...layer.transform, ...transform } }
          : layer,
      ),
    };
  }

  setLayerLocked(
    project: PhotoProject,
    layerId: string,
    locked: boolean,
  ): PhotoProject {
    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId ? { ...layer, locked } : layer,
      ),
    };
  }

  renameLayer(
    project: PhotoProject,
    layerId: string,
    name: string,
  ): PhotoProject {
    return {
      ...project,
      layers: project.layers.map((layer) =>
        layer.id === layerId ? { ...layer, name } : layer,
      ),
    };
  }

  duplicateLayer(project: PhotoProject, layerId: string): PhotoProject {
    const sourceLayer = project.layers.find((l) => l.id === layerId);
    if (!sourceLayer) {
      return project;
    }

    const sourceIndex = project.layers.findIndex((l) => l.id === layerId);
    const duplicatedLayer: PhotoLayer = {
      ...sourceLayer,
      id: generateId(),
      name: `${sourceLayer.name} Copy`,
    };

    const layers = [...project.layers];
    layers.splice(sourceIndex + 1, 0, duplicatedLayer);

    return {
      ...project,
      layers,
      selectedLayerIndex: sourceIndex + 1,
    };
  }

  selectLayer(project: PhotoProject, layerId: string): PhotoProject {
    const index = project.layers.findIndex((l) => l.id === layerId);
    if (index === -1) {
      return project;
    }

    return {
      ...project,
      selectedLayerIndex: index,
    };
  }

  getSelectedLayer(project: PhotoProject): PhotoLayer | null {
    if (
      project.selectedLayerIndex < 0 ||
      project.selectedLayerIndex >= project.layers.length
    ) {
      return null;
    }
    return project.layers[project.selectedLayerIndex];
  }

  getLayer(project: PhotoProject, layerId: string): PhotoLayer | null {
    return project.layers.find((l) => l.id === layerId) ?? null;
  }

  async renderComposite(
    project: PhotoProject,
    options: CompositeOptions = {},
  ): Promise<ImageBitmap> {
    const width = options.width ?? project.width;
    const height = options.height ?? project.height;
    const includeHidden = options.includeHidden ?? false;
    const backgroundColor = options.backgroundColor ?? project.backgroundColor;
    if (
      !this.canvas ||
      this.canvas.width !== width ||
      this.canvas.height !== height
    ) {
      this.canvas = new OffscreenCanvas(width, height);
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    }

    const ctx = this.ctx!;
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, width, height);
    for (const layer of project.layers) {
      // Skip hidden layers unless includeHidden is true
      if (!layer.visible && !includeHidden) {
        continue;
      }

      // Skip layers without content
      if (!layer.content && layer.type === "image") {
        continue;
      }
      ctx.globalAlpha = layer.opacity;
      ctx.globalCompositeOperation = this.getCanvasBlendMode(layer.blendMode);
      if (layer.content) {
        // Adjustments and the mask are properties of the layer's pixels, so they
        // have to be resolved before the layer is blended. Reading them here is
        // what makes them render at all: the composite used to draw
        // `layer.content` raw, so a brightness adjustment changed the panel and
        // nothing else.
        const pixels = await this.resolveLayerPixels(layer);
        ctx.save();
        this.applyLayerTransform(ctx, layer, width, height);
        ctx.drawImage(pixels, 0, 0);
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";

    return createImageBitmap(this.canvas);
  }

  /** The composite as an image file, which is how a photo leaves the editor. */
  async renderCompositeBlob(
    project: PhotoProject,
    options: CompositeOptions & { type?: string; quality?: number } = {},
  ): Promise<Blob> {
    await this.renderComposite(project, options);
    const canvas = this.canvas;
    if (!canvas) throw new Error("Composite produced no canvas");
    return canvas.convertToBlob({
      type: options.type ?? "image/png",
      quality: options.quality,
    });
  }

  /** A layer's pixels with its adjustments and mask applied, cached. */
  private async resolveLayerPixels(layer: PhotoLayer): Promise<ImageBitmap> {
    const content = layer.content!;
    const enabled = layer.adjustments.filter((a) => a.enabled);
    if (enabled.length === 0 && !layer.mask) return content;

    const key = JSON.stringify({
      adjustments: enabled.map((a) => [a.type, a.params]),
      masked: !!layer.mask,
    });
    const cached = this.rendered.get(layer.id);
    if (cached && cached.source === content && cached.key === key) {
      return cached.bitmap;
    }

    let pixels = content;
    if (enabled.length > 0) {
      pixels = await getPhotoAdjustmentEngine().applyAdjustments(pixels, enabled);
    }
    if (layer.mask) pixels = await this.applyMask(pixels, layer.mask);

    cached?.bitmap.close();
    this.rendered.set(layer.id, { source: content, key, bitmap: pixels });
    return pixels;
  }

  /** Keep only what the mask covers, by its alpha. */
  private async applyMask(
    pixels: ImageBitmap,
    mask: ImageBitmap,
  ): Promise<ImageBitmap> {
    if (
      !this.layerCanvas ||
      this.layerCanvas.width !== pixels.width ||
      this.layerCanvas.height !== pixels.height
    ) {
      this.layerCanvas = new OffscreenCanvas(pixels.width, pixels.height);
    }
    const ctx = this.layerCanvas.getContext("2d");
    if (!ctx) return pixels;
    ctx.clearRect(0, 0, pixels.width, pixels.height);
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(pixels, 0, 0);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(mask, 0, 0, pixels.width, pixels.height);
    ctx.globalCompositeOperation = "source-over";
    return createImageBitmap(this.layerCanvas);
  }

  private applyLayerTransform(
    ctx: OffscreenCanvasRenderingContext2D,
    layer: PhotoLayer,
    _canvasWidth: number,
    _canvasHeight: number,
  ): void {
    const { transform, content } = layer;
    if (!content) return;

    const contentWidth = content.width;
    const contentHeight = content.height;
    const anchorX = contentWidth * transform.anchorX;
    const anchorY = contentHeight * transform.anchorY;
    ctx.translate(transform.x + anchorX, transform.y + anchorY);
    ctx.rotate((transform.rotation * Math.PI) / 180);
    ctx.scale(transform.scale, transform.scale);
    ctx.translate(-anchorX, -anchorY);
  }

  private getCanvasBlendMode(
    blendMode: PhotoBlendMode,
  ): GlobalCompositeOperation {
    const blendModeMap: Record<PhotoBlendMode, GlobalCompositeOperation> = {
      normal: "source-over",
      multiply: "multiply",
      screen: "screen",
      overlay: "overlay",
      softLight: "soft-light",
      hardLight: "hard-light",
      colorDodge: "color-dodge",
      colorBurn: "color-burn",
      difference: "difference",
      exclusion: "exclusion",
      hue: "hue",
      saturation: "saturation",
      color: "color",
      luminosity: "luminosity",
    };

    return blendModeMap[blendMode] ?? "source-over";
  }

  async flattenLayers(project: PhotoProject): Promise<PhotoProject> {
    if (project.layers.length === 0) {
      return project;
    }

    const composite = await this.renderComposite(project);
    const flattenedLayer = this.createLayer({
      name: "Flattened",
      type: "image",
      content: composite,
    });

    return {
      ...project,
      layers: [flattenedLayer],
      selectedLayerIndex: 0,
    };
  }

  async mergeLayerDown(
    project: PhotoProject,
    layerId: string,
  ): Promise<PhotoProject> {
    const layerIndex = project.layers.findIndex((l) => l.id === layerId);
    if (layerIndex <= 0) {
      // Can't merge the bottom layer or if layer not found
      return project;
    }

    const topLayer = project.layers[layerIndex];
    const bottomLayer = project.layers[layerIndex - 1];
    const tempProject: PhotoProject = {
      ...project,
      layers: [bottomLayer, topLayer],
      backgroundColor: "transparent",
    };
    const mergedContent = await this.renderComposite(tempProject);
    const mergedLayer: PhotoLayer = {
      ...bottomLayer,
      content: mergedContent,
      // New pixels, so the old id no longer describes them. Keeping it would
      // reload the pre-merge layer.
      contentMediaId: null,
      name: bottomLayer.name,
    };
    const layers = [...project.layers];
    layers.splice(layerIndex - 1, 2, mergedLayer);

    return {
      ...project,
      layers,
      selectedLayerIndex: Math.min(
        project.selectedLayerIndex,
        layers.length - 1,
      ),
    };
  }

  canModifyLayer(project: PhotoProject, layerId: string): boolean {
    const layer = this.getLayer(project, layerId);
    return layer !== null && !layer.locked;
  }

  getVisibleLayers(project: PhotoProject): PhotoLayer[] {
    return project.layers.filter((l) => l.visible);
  }

  getLayerCount(project: PhotoProject): number {
    return project.layers.length;
  }

  dispose(): void {
    this.canvas = null;
    this.ctx = null;
    this.layerCanvas = null;
    for (const entry of this.rendered.values()) entry.bitmap.close();
    this.rendered.clear();
    this.projects.clear();
  }
}
let photoEngineInstance: PhotoEngine | null = null;

export function getPhotoEngine(): PhotoEngine {
  if (!photoEngineInstance) {
    photoEngineInstance = new PhotoEngine();
  }
  return photoEngineInstance;
}

export function initializePhotoEngine(config: PhotoEngineConfig): PhotoEngine {
  photoEngineInstance = new PhotoEngine(config);
  return photoEngineInstance;
}
