/**
 * Changing a graphic's type from the Inspector.
 *
 * A shape, an SVG and a sticker are three clip shapes in three separate maps
 * inside the GraphicsEngine, so "make this an emoji instead" is a move between
 * maps rather than a field write. What has to survive that move is everything
 * the user did to the clip that is not about its kind: where it sits, how long
 * it runs, how it is animated — and its id, because the selection, the timeline
 * lane and the Inspector all key on it.
 *
 * The second half reads the store and the UI, since a conversion that the undo
 * stack cannot reverse, or that leaves a stale ShotStack side-band entry behind,
 * is not usable regardless of what the engine did.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GraphicsEngine } from "../packages/actioneditor-core/src/graphics/graphics-engine";
import {
  PLACEHOLDER_SVG_CONTENT,
  type ShapeClip,
  type StickerClip,
  type SVGClip,
} from "../packages/actioneditor-core/src/graphics/types";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** A shape positioned and animated, so a conversion has something to lose. */
function makeShape(engine: GraphicsEngine): ShapeClip {
  const shape = engine.createShape(
    { shapeType: "star", width: 200, height: 200 },
    "track-graphics",
    2.5,
    4,
  );
  const positioned = engine.updateShapeClip(shape.id, {
    transform: { position: { x: 0.25, y: 0.75 }, rotation: 45 },
    blendOpacity: 0.5,
    keyframes: [
      { id: "kf-1", time: 0, property: "opacity", value: 0, easing: "linear" },
      { id: "kf-2", time: 1, property: "opacity", value: 1, easing: "linear" },
    ],
  });
  assert.ok(positioned);
  return positioned;
}

test("converting a shape to an SVG keeps everything that is not the shape", () => {
  const engine = new GraphicsEngine();
  const shape = makeShape(engine);

  const converted = engine.convertGraphicClip(shape.id, "svg") as SVGClip;

  assert.equal(converted.type, "svg");
  assert.equal(converted.id, shape.id, "the selection keys on the id");
  assert.equal(converted.trackId, shape.trackId);
  assert.equal(converted.startTime, 2.5);
  assert.equal(converted.duration, 4);
  assert.deepEqual(converted.transform, shape.transform);
  assert.equal(converted.keyframes.length, 2);
  assert.equal(converted.blendOpacity, 0.5);
  assert.equal(
    converted.svgContent,
    PLACEHOLDER_SVG_CONTENT,
    "a converted clip has to draw something, or the switch reads as a delete",
  );

  assert.equal(
    engine.getShapeClip(shape.id),
    undefined,
    "left in the shape map too, the graphic would render twice",
  );
  assert.equal(engine.getSVGClip(shape.id)?.id, shape.id);
  assert.equal(engine.getAllShapeClips().length, 0);
  assert.equal(engine.getAllSVGClips().length, 1);
});

test("converting an SVG to a sticker lands a drawable emoji", () => {
  const engine = new GraphicsEngine();
  const shape = makeShape(engine);
  engine.convertGraphicClip(shape.id, "svg");

  const sticker = engine.convertGraphicClip(
    shape.id,
    "sticker",
  ) as StickerClip;

  assert.equal(sticker.type, "emoji");
  assert.equal(sticker.id, shape.id);
  assert.deepEqual(sticker.transform, shape.transform);
  assert.match(
    sticker.imageUrl,
    /^data:image\/svg\+xml/,
    "the canvas-free fallback has to be something an image element can draw",
  );
  assert.equal(engine.getSVGClip(shape.id), undefined);
  assert.equal(engine.getStickerClip(shape.id)?.id, shape.id);
});

test("converting a sticker back to a shape starts from the defaults", () => {
  const engine = new GraphicsEngine();
  const shape = makeShape(engine);
  engine.convertGraphicClip(shape.id, "sticker");

  const back = engine.convertGraphicClip(shape.id, "shape") as ShapeClip;

  assert.equal(back.type, "shape");
  assert.equal(back.shapeType, "rectangle");
  assert.equal(back.style.fill.color, "#3b82f6");
  assert.equal(back.startTime, 2.5);
  assert.equal(engine.getStickerClip(shape.id), undefined);
  assert.equal(engine.getShapeClip(shape.id)?.id, shape.id);
});

test("swapping a shape's geometry is not a conversion", () => {
  const engine = new GraphicsEngine();
  const shape = makeShape(engine);
  engine.updateShapeStyle(engine.getShapeClip(shape.id) as ShapeClip, {
    fill: { type: "solid", color: "#ff0000", opacity: 1 },
  });

  const circle = engine.convertGraphicClip(shape.id, "shape", {
    shapeType: "circle",
  }) as ShapeClip;

  assert.equal(circle.shapeType, "circle");
  assert.equal(
    circle.style.fill.color,
    "#ff0000",
    "picking a different geometry should not throw away the styling",
  );
  assert.equal(engine.getAllShapeClips().length, 1);
  assert.equal(engine.getAllSVGClips().length, 0);
  assert.deepEqual(circle.transform, shape.transform);
});

test("a conversion can be undone and redone across maps", () => {
  const engine = new GraphicsEngine();
  const shape = makeShape(engine);
  const before = engine.getShapeClip(shape.id) as ShapeClip;

  const after = engine.convertGraphicClip(shape.id, "sticker") as StickerClip;

  // Undo: the live clip is a sticker, the snapshot is a shape. The per-kind
  // replace methods refuse this, which is why replaceGraphicClip exists.
  assert.equal(
    engine.replaceStickerClip(shape.id, before as unknown as StickerClip)?.type,
    "shape",
    "replaceStickerClip writes into its own map without checking the kind",
  );
  engine.convertGraphicClip(shape.id, "sticker");

  const undone = engine.replaceGraphicClip(shape.id, before) as ShapeClip;
  assert.equal(undone.type, "shape");
  assert.equal(undone.shapeType, "star");
  assert.equal(engine.getStickerClip(shape.id), undefined);
  assert.equal(engine.getShapeClip(shape.id)?.id, shape.id);

  const redone = engine.replaceGraphicClip(shape.id, after) as StickerClip;
  assert.equal(redone.type, "emoji");
  assert.equal(engine.getShapeClip(shape.id), undefined);
  assert.equal(engine.getStickerClip(shape.id)?.id, shape.id);
});

test("converting a missing clip reports rather than inventing one", () => {
  const engine = new GraphicsEngine();
  assert.equal(engine.convertGraphicClip("nope", "svg"), undefined);
  assert.equal(engine.getAllSVGClips().length, 0);
});

test("undo/redo routes graphics restores on the snapshot's own kind", () => {
  const src = readSource("packages/actioneditor-editor/stores/project-store.ts");
  const restore = src.slice(
    src.indexOf("function restoreClipFromSnapshot"),
    src.indexOf('if (clipType === "timeline")'),
  );

  assert.match(
    restore,
    /replaceGraphicClip\(/,
    "the per-kind replace methods cannot restore a clip that changed kind",
  );
  assert.match(restore, /GRAPHIC_SNAPSHOT_TYPES\.has\(snap\.type/);
  assert.doesNotMatch(
    restore,
    /replaceShapeClip\(|replaceSVGClip\(|replaceStickerClip\(/,
    "an entry records the kind from BEFORE the edit, so redo would route to the wrong map",
  );
});

test("a conversion keeps the shape side-band honest", () => {
  const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
  // lastIndexOf: the name appears first in the ProjectState interface.
  const implementation = store.lastIndexOf("convertGraphicClip: (");
  const convert = store.slice(
    implementation,
    store.indexOf("deleteShapeClip: (clipId", implementation),
  );

  assert.match(convert, /beginPropertySnapshot\(clipId\)/, "or it is not undoable");
  assert.match(
    convert,
    /withShapeSideband/,
    "a clip that just became a shape is dropped from every save without an entry",
  );
  assert.match(
    convert,
    /withoutShapeSideband/,
    "and one that stopped being a shape comes back as one on the next load",
  );

  const sideband = read("packages/actioneditor-editor/stores/graphics-sideband.ts");
  assert.match(sideband, /export function withoutShapeSideband/);
});

test("the Inspector offers the graphic's type where the graphic is edited", () => {
  const inspector = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
  assert.match(inspector, /GraphicKindSection/);
  assert.match(
    inspector,
    /const graphicKind: GraphicConversionTarget \| null =/,
  );
  assert.ok(
    inspector.indexOf("<GraphicKindSection") <
      inspector.indexOf('<Section title={t("sections.transform")}'),
    "someone opening the Inspector on a graphic is there to change the graphic",
  );
  assert.doesNotMatch(
    inspector,
    /<ShapeSection|<SVGSection/,
    "kind-specific settings live in the Graphic section now, not twice",
  );

  const section = read(
    "packages/actioneditor-editor/editor/inspector/GraphicKindSection.tsx",
  );
  for (const kind of ['"shape"', '"svg"', '"sticker"']) {
    assert.ok(section.includes(kind), `missing the ${kind} branch`);
  }
  assert.match(section, /ShapeSection/);
  assert.match(section, /SVGSection/);
  assert.match(section, /EmojiQuickGrid/);
  assert.doesNotMatch(section, /AiSvgGraphicsSection/, "AI SVG generation went with OmniSVG");
});

test("the timeline adds a graphic and the Inspector authors it", () => {
  const pickers = read("packages/actioneditor-editor/editor/graphics/GraphicPickers.tsx");
  for (const exported of [
    "export const SHAPE_OPTIONS",
    "export const ShapeTypeGrid",
    "export const SvgImportButton",
    "export const EmojiQuickGrid",
  ]) {
    assert.ok(pickers.includes(exported), `missing ${exported}`);
  }

  // Adding a graphic is the `+` on its lane, which answers "which track" and
  // "when" that a panel-side picker had to guess at.
  const addButton = read(
    "packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx",
  );
  assert.match(addButton, /addGraphic\("svg"\)/);
  assert.match(addButton, /addGraphic\("sticker"\)/);
  // Each kind has its own create path, so adding one is a single undo rather
  // than a create plus a conversion.
  assert.match(
    addButton,
    /store\.importSVG\(PLACEHOLDER_SVG_CONTENT, track\.id, start\)/,
  );
  assert.match(addButton, /store\.createStickerClip\(/);
  assert.doesNotMatch(addButton, /convertGraphicClip/);
  assert.match(
    addButton,
    /select\(\{ type: "shape-clip", id: clip\.id/,
    "the new graphic has to land selected, or the Inspector has nothing to author",
  );

  assert.equal(
    existsSync(join(process.cwd(), "packages/actioneditor-editor/editor/AssetsPanel.tsx")),
    false,
    "the Graphics tab is gone with the left rail; the Inspector owns every graphic control",
  );

  const shapeSection = read(
    "packages/actioneditor-editor/editor/inspector/ShapeSection.tsx",
  );
  assert.match(shapeSection, /<ShapeTypeGrid/);
  assert.doesNotMatch(
    shapeSection,
    /ShapeTypeDisplay/,
    "the shape type is a control now, not a read-only badge",
  );
});
