/**
 * photo-editing.test.ts — the photo editor's chain had two breaks and no ends.
 *
 * `RetouchingEngine` did real pixel work and handed back a new `ImageBitmap`
 * that nothing wrote anywhere. `renderComposite` ignored `layer.adjustments`, so
 * an adjustment changed the panel and nothing else. There was no way to get a
 * composite out to the timeline, no serialization for layers whose content is an
 * `ImageBitmap`, no undo entry, and the two built panels were mounted nowhere.
 *
 * The composite itself needs OffscreenCanvas, so the pixel path is exercised in
 * the browser suite; what is asserted here is the state machine around it — the
 * serialization split that makes pixels survive, and the wiring that makes each
 * of those breaks impossible to reintroduce quietly.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

import { PhotoEngine } from "../packages/actioneditor-core/src/photo/photo-engine";
import {
  ADJUSTMENT_TYPES,
  type PhotoProject,
} from "../packages/actioneditor-core/src/photo/types";
import { photoContentIdsIn } from "../packages/actioneditor-editor/services/media-orphan-sweep";
import { HeldState } from "../packages/actioneditor-editor/stores/engine-history";
import { readSource } from "./helpers/read-source";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const read = (rel: string) => readFileSync(resolve(repoRoot, rel), "utf8");

const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
const content = read("packages/actioneditor-editor/services/photo-content.ts");
const section = read("packages/actioneditor-editor/editor/inspector/PhotoEditorSection.tsx");
const inspector = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
const engineSource = read("packages/actioneditor-core/src/photo/photo-engine.ts");
const adjustments = read("packages/actioneditor-core/src/photo/photo-adjustments.ts");
const photoTypes = read("packages/actioneditor-core/src/photo/types.ts");
const historyTypes = read("packages/actioneditor-editor/stores/project/types.ts");
const engineState = read("packages/actioneditor-editor/stores/engine-project-state.ts");
const extensions = read("lib/editor/extensions.ts");
const extSync = read("lib/editor/ext-sync.ts");
const liveEngines = read("lib/editor/live-engines.ts");
const reconstruct = read("lib/editor/reconstruct-template-graphics.ts");

/** A project with one layer whose pixels are "stored" under a known id. */
function oneLayerProject(engine: PhotoEngine): PhotoProject {
  const project = engine.setProject(engine.createProject(800, 600, "Portrait"));
  const withLayer = engine.addLayer(project, {
    name: "Background",
    type: "image",
    contentMediaId: "photo-layer-1",
  });
  return engine.setProject(withLayer);
}

// ── The projects survive a save ──────────────────────────────────────────────

test("a layer is saved by reference to its pixels, not as pixels", () => {
  const engine = new PhotoEngine();
  const project = oneLayerProject(engine);

  const [saved] = engine.serializeState();
  assert.equal(saved.id, project.id);
  assert.equal(saved.layers[0].contentMediaId, "photo-layer-1");
  assert.ok(
    !("content" in saved.layers[0]),
    "an ImageBitmap in the saved shape is what made photo projects unsaveable",
  );
  assert.doesNotThrow(
    () => JSON.stringify(saved),
    "the snapshot has to be JSON, or neither undo nor a template can hold it",
  );
});

test("reloading restores the stack and keeps pointing at the same pixels", () => {
  const engine = new PhotoEngine();
  const project = oneLayerProject(engine);
  engine.setProject(engine.setLayerOpacity(project, project.layers[0].id, 0.4));
  const saved = JSON.parse(JSON.stringify(engine.serializeState()));

  const reopened = new PhotoEngine();
  reopened.loadState(saved);
  const back = reopened.getProject(project.id);
  assert.equal(back?.layers[0].opacity, 0.4);
  assert.equal(back?.layers[0].contentMediaId, "photo-layer-1");
  assert.equal(
    back?.layers[0].content,
    null,
    "pixels come from the blob store; the load side only restores metadata",
  );
});

test("loading replaces rather than merges", () => {
  const engine = new PhotoEngine();
  oneLayerProject(engine);
  engine.loadState([]);
  assert.equal(
    engine.getAllProjects().length,
    0,
    "one project's photo layers must not leak into the next",
  );
});

test("every layer's pixels are named, so a blob sweep keeps them", () => {
  const engine = new PhotoEngine();
  oneLayerProject(engine);
  assert.deepEqual(engine.contentMediaIds(), ["photo-layer-1"]);

  assert.match(
    store,
    /contentMediaIds\(\) \?\? \[\]/,
    "layer pixels are blobs that no library item references, so the sweep has to be told",
  );
  assert.match(
    store,
    /photoContentIdsIn\(\[\.\.\.clipUndoStack, \.\.\.clipRedoStack\]\)/,
    "a retouch undo needs the pre-stroke pixels, which only the snapshot names",
  );
});

test("stored pixels are never overwritten in place", () => {
  const persist = content.slice(
    content.indexOf("export async function persistLayerBitmap"),
    content.indexOf("/** Decode stored pixels"),
  );
  assert.match(persist, /const id = contentId\(\);/);
  assert.doesNotMatch(
    persist,
    /layer\.contentMediaId/,
    "reusing one id per layer would overwrite the pixels an undo has to restore",
  );
});

test("the sweep's walk reaches ids nested inside a history entry", () => {
  // The ids sit two wrappers deep — entry, then snapshot, then layers — so a
  // shallow scan of the entry would miss every one of them.
  assert.deepEqual(
    photoContentIdsIn([
      {
        type: "engine:photoProjects",
        beforeSnapshot: [{ layers: [{ contentMediaId: "old-pixels" }] }],
        afterSnapshot: [{ layers: [{ contentMediaId: "new-pixels" }] }],
      },
    ]),
    ["old-pixels", "new-pixels"],
  );
  // A large snapshot is held as its text.
  const held = new HeldState('[{"layers":[{"contentMediaId":"held-pixels"}]}]');
  assert.deepEqual(photoContentIdsIn([{ beforeSnapshot: held }]), ["held-pixels"]);
  assert.deepEqual(photoContentIdsIn(null), []);

  let deep: Record<string, unknown> = { contentMediaId: "too-deep" };
  for (let i = 0; i < 12; i++) deep = { nested: deep };
  assert.deepEqual(
    photoContentIdsIn(deep),
    [],
    "the walk is bounded, so a pathological snapshot cannot hang a sweep",
  );
});

// ── Pixels have somewhere to go ──────────────────────────────────────────────

test("new pixels can be written back onto a layer", () => {
  const engine = new PhotoEngine();
  const project = oneLayerProject(engine);
  const fake = { width: 8, height: 8 } as unknown as ImageBitmap;

  const retouched = engine.setLayerContent(
    project,
    project.layers[0].id,
    fake,
    "photo-layer-2",
  );
  assert.equal(retouched.layers[0].content, fake);
  assert.equal(
    retouched.layers[0].contentMediaId,
    "photo-layer-2",
    "retouched pixels are new pixels and need their own id, or a reload undoes them",
  );

  // Hydration is not an edit: it must not renumber the pixels it just loaded.
  const hydrated = engine.setLayerContent(retouched, project.layers[0].id, fake);
  assert.equal(hydrated.layers[0].contentMediaId, "photo-layer-2");
});

test("a merge stops claiming the pixels it replaced", () => {
  assert.match(
    engineSource,
    /contentMediaId: null,\n\s*name: bottomLayer\.name/,
    "mergeLayerDown kept the lower layer's id over merged pixels",
  );
});

test("the retouch write-back exists and is stored", () => {
  const body = store.slice(
    store.indexOf("applyPhotoRetouch: async ("),
    store.indexOf("addPhotoAdjustment: ("),
  );
  assert.ok(body.length > 0, "the action has to exist");
  assert.match(body, /retouching\.spotHeal\(/);
  assert.match(body, /retouching\.cloneStamp\(/);
  assert.match(body, /retouching\.removeRedEye\(/);
  assert.match(
    body,
    /setLayerContent\(project, layerId, retouched, null\)/,
    "the returned bitmap has to land on the layer — this is the break",
  );
  assert.match(body, /commitPhotoLayerPixels\(/, "and be stored");
  assert.match(body, /if \(layer\.locked\) return project/, "locked means locked");
});

// ── Adjustments render ───────────────────────────────────────────────────────

test("the composite resolves each layer's adjustments", () => {
  const composite = engineSource.slice(
    engineSource.indexOf("async renderComposite("),
    engineSource.indexOf("/** The composite as an image file"),
  );
  assert.match(
    composite,
    /await this\.resolveLayerPixels\(layer\)/,
    "drawing layer.content raw is why an adjustment changed nothing",
  );
  assert.doesNotMatch(
    composite,
    /drawImage\(layer\.content, 0, 0\)/,
    "the raw draw has to be gone, not merely bypassed",
  );

  const resolve_ = engineSource.slice(
    engineSource.indexOf("private async resolveLayerPixels("),
    engineSource.indexOf("/** Keep only what the mask covers"),
  );
  assert.match(resolve_, /getPhotoAdjustmentEngine\(\)\.applyAdjustments\(/);
  assert.match(
    resolve_,
    /this\.rendered\.set\(layer\.id/,
    "a full filter pass per repaint would make the panel unusable",
  );
  assert.match(resolve_, /layer\.mask/, "the mask field also has to mean something");
});

test("only adjustments that render are offered", () => {
  const applied = adjustments.slice(adjustments.indexOf("async applyAdjustments("));
  for (const type of ADJUSTMENT_TYPES) {
    assert.match(
      applied,
      new RegExp(`case "${type}":`),
      `${type} is offered but has no branch, so asking for it does nothing`,
    );
  }
  for (const dead of ["whites", "blacks", "clarity"]) {
    assert.ok(
      !ADJUSTMENT_TYPES.includes(dead as never),
      `${dead} had no branch in applyAdjustments and was still on offer`,
    );
  }
  // The union is derived from the list, so the two cannot drift apart.
  assert.match(
    photoTypes,
    /export type AdjustmentType = \(typeof ADJUSTMENT_TYPES\)\[number\];/,
  );
});

// ── There is a way out ──────────────────────────────────────────────────────

test("a composite can leave as a media item", () => {
  assert.match(engineSource, /async renderCompositeBlob\(/);
  assert.match(engineSource, /canvas\.convertToBlob\(/);

  const exportAction = store.slice(
    store.indexOf("exportPhotoToMediaLibrary: async ("),
    store.lastIndexOf("getPhotoProject: (projectId: string)"),
  );
  assert.match(exportAction, /new File\(\[blob\]/);
  assert.match(
    exportAction,
    /get\(\)\.importMedia\(file\)/,
    "importMedia is what makes it an ordinary image clip source",
  );
});

test("flattening bakes the adjustments and stores the result", () => {
  const flatten = store.slice(
    store.indexOf("flattenPhotoProject: async ("),
    store.indexOf("exportPhotoToMediaLibrary: async ("),
  );
  assert.match(flatten, /flattenLayers\(project\)/);
  assert.match(
    flatten,
    /commitPhotoLayerPixels\(/,
    "flattened pixels are new pixels; unstored, they vanish on reload",
  );
});

// ── Undo ────────────────────────────────────────────────────────────────────

test("photo edits land on the undo stack", () => {
  assert.match(historyTypes, /"engine:photoProjects"/);
  const target = store.slice(
    store.indexOf('type: "engine:photoProjects"'),
    store.indexOf("  ],\n  {\n    debounceMs: PROPERTY_EDIT_DEBOUNCE_MS"),
  );
  assert.ok(target.length > 0, "the recorder needs a photo target");
  assert.match(target, /getCorePhotoEngine\(\)\.serializeState\(\)/, "capture");
  assert.match(target, /engine\.loadState\(/, "restore");
  assert.match(
    target,
    /void hydratePhotoPixels\(\)/,
    "restoring metadata without pixels leaves the canvas blank",
  );
  assert.match(
    target,
    /getCorePhotoEngine\(\)\.onStateChange\(onChange\)/,
    "without a subscription the recorder never hears about an edit",
  );
});

test("the engine announces every write once", () => {
  assert.match(engineSource, /setProject\(project: PhotoProject\): PhotoProject \{/);
  const setProject = engineSource.slice(
    engineSource.indexOf("setProject(project: PhotoProject)"),
    engineSource.indexOf("deleteProject("),
  );
  assert.match(setProject, /this\.notifyChange\(\)/);
  assert.match(
    store,
    /function mutatePhoto\(/,
    "one write path, or the store mirror and the engine drift",
  );
});

// ── Persistence plumbing and the panels ─────────────────────────────────────

test("photo projects ride both save paths", () => {
  assert.match(engineState, /getPhotoEngine\(\)\.serializeState\(\)/);
  assert.match(engineState, /getPhotoEngine\(\)\.loadState\(project\.photoProjects/);
  assert.match(extensions, /photoProjects\?: PhotoProjectExt\[\];/);
  assert.match(extensions, /photoProjects: \(v\) => v\.length > 0/);
  assert.match(extSync, /opts\.photoEngine,/);
  assert.match(
    liveEngines,
    /opts\.photoEngine = getPhotoEngine\(\)/,
    "the MCP save path collects engines separately; missing here means agent saves drop the layers",
  );
  assert.match(reconstruct, /orProject\.photoProjects = ext\?\.photoProjects/);
  assert.match(
    store,
    /adoptPhotoProjectsFromEngine\(\)/,
    "a load has to mirror the engine into the store and fetch the pixels",
  );
});

test("the panels are reachable from the editor", () => {
  assert.match(inspector, /<PhotoEditorSection/);
  assert.match(inspector, /clipType === "image" && selectedClip/);
  assert.match(section, /<PhotoLayersSection/);
  assert.match(section, /<RetouchingSection/);
});

test("a retouch has coordinates to work from", () => {
  // The tools take a point, and the panels had no canvas — so there was no way
  // for a person to say where to heal.
  assert.match(section, /<canvas/);
  assert.match(section, /onClick=\{onCanvasClick\}/);
  assert.match(section, /applyPhotoRetouch\(/);
  assert.match(section, /setCloneSource\(/, "clone stamp needs a source first");
});

test("the panel offers only real retouch tools", () => {
  const tools = read("packages/actioneditor-editor/editor/inspector/RetouchingSection.tsx");
  assert.match(tools, /"spotHeal"/);
  assert.match(tools, /"cloneStamp"/);
  assert.match(tools, /"redEyeRemoval"/);
  for (const absent of ["dodge", "burn", "skinSmooth", "frequencySeparation"]) {
    assert.doesNotMatch(
      tools,
      new RegExp(absent, "i"),
      "the toolset is three tools; implying a full retouch suite is the dishonest part",
    );
  }
});

test("the duplicate photo bridge is gone", () => {
  // It kept its own Map of photo projects, was never initialized, and was the
  // obvious thing for the next contributor to wire up instead of the store.
  assert.throws(
    () => read("packages/actioneditor-editor/bridges/photo-bridge.ts"),
    "the dead parallel implementation should not be resurrected",
  );
  const barrel = read("packages/actioneditor-editor/bridges/index.ts");
  assert.doesNotMatch(barrel, /photo-bridge/);
});
