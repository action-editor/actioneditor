/**
 * Lottie clips.
 *
 * A Lottie is a graphic, not a track type of its own: it shares the graphics
 * lane with shapes, SVGs and stickers, which is why it inherits their
 * placement, ordering and inspector transform controls for free.
 *
 * The property worth pinning is the same one the 3D scenes have — there is no
 * bake. `lottie-web` would normally play itself against a wall clock, which
 * cannot work for an export that asks for time `T` in a headless tab with no
 * rAF at all. Every frame is a seek, so the preview and the encoded file land
 * on the same frame. That holds while four wires stay connected:
 *
 *   1. `VideoEngine` composites `lottie` clips through its injected provider.
 *   2. The provider is registered from the engine store, not from `Preview`.
 *   3. `ExportEngine` counts Lottie clips when it measures the project.
 *   4. The clips are saved with the project, or a reload loses them.
 *
 * The importer mapping is pure, so it is exercised directly; the wiring is
 * asserted over the source, since neither a DOM nor `lottie-web` exists here.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AnimationImporter } from "../packages/actioneditor-core/src/animation/animation-importer";
import type { AnimationSchema } from "../packages/actioneditor-core/src/animation/animation-schema";
import { editorTools } from "../lib/mcp/tools/editor";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// A two-second animation: 60 frames at 30fps.
const document60 = { v: "5.7.4", fr: 30, ip: 0, op: 60, w: 512, h: 512 };

const schema = (
  layer: Record<string, unknown>,
  asset: Record<string, unknown>,
): AnimationSchema =>
  ({
    version: "1.0",
    project: { name: "t", width: 1920, height: 1080, fps: 30, duration: 10 },
    assets: { lottie: [asset] },
    layers: [layer],
  }) as unknown as AnimationSchema;

// ── The importer maps a Lottie layer onto a graphics clip ───────────────────

{
  const result = new AnimationImporter().import(
    schema(
      {
        id: "badge",
        type: "lottie",
        assetId: "tick",
        startTime: 2,
        position: { x: 480, y: 270 },
        scale: { x: 0.25, y: 0.25 },
      },
      { id: "tick", data: document60 },
    ),
    { validateSchema: false },
  );

  assert.equal(result.success, true, result.errors.join("; "));
  const clip = result.lottieClips?.[0];
  assert.ok(clip, "a lottie layer must produce a clip, not a 'not supported' warning");
  assert.equal(clip!.type, "lottie");
  assert.equal(clip!.startTime, 2);

  // The document's own length, rather than the whole composition: a two-second
  // animation stretched over ten seconds just freezes for eight of them.
  assert.equal(clip!.duration, 2);

  // Graphics clips are placed in fractions of the canvas, not in pixels — the
  // schema speaks pixels, so the importer is where the conversion happens.
  assert.equal(clip!.transform.position.x, 0.25);
  assert.equal(clip!.transform.position.y, 0.25);
  assert.equal(clip!.transform.scale.x, 0.25);
  assert.equal(clip!.loop, true, "a motion graphic loops unless told otherwise");
  assert.deepEqual(clip!.animationJson, document60);
}

{
  // A remote document's length is unknowable until it is fetched, so the clip
  // falls back to the composition and says so rather than guessing silently.
  const result = new AnimationImporter().import(
    schema(
      { id: "l", type: "lottie", assetId: "remote" },
      { id: "remote", url: "https://example.test/a.json" },
    ),
    { validateSchema: false },
  );
  assert.equal(result.lottieClips?.[0].duration, 10);
  assert.equal(result.lottieClips?.[0].url, "https://example.test/a.json");
  assert.ok(
    result.warnings.some((w) => /remote/.test(w)),
    "an unknown duration has to be reported, not hidden",
  );

  // A layer pointing at nothing is an error, not an invisible clip.
  const dangling = new AnimationImporter().import(
    schema({ id: "l", type: "lottie", assetId: "missing" }, { id: "other" }),
    { validateSchema: false },
  );
  assert.equal(dangling.success, false);
}

// ── Seek, never play ────────────────────────────────────────────────────────

{
  const renderer = read("packages/actioneditor-editor/editor/preview/lottie-renderer.ts");
  assert.ok(
    renderer.includes("goToAndStop"),
    "every frame must be a seek — a playing animation cannot be exported frame by frame",
  );
  assert.ok(
    /goToAndStop\(frame, true\);[\s\S]*clearRect\([\s\S]*renderFrame\(renderer\.renderedFrame, true\)/.test(renderer),
    "lottie-web skips a frame already drawn and draws nothing when no value changed; after our clear it must be made to draw, or a held frame is blank",
  );
  assert.ok(
    /autoplay:\s*false/.test(renderer),
    "an autoplaying animation races the compositor",
  );
  assert.ok(
    !/requestAnimationFrame\(/.test(renderer),
    "the headless worker drives frames itself and has no rAF to play against",
  );
  assert.ok(
    /renderer:\s*"canvas"/.test(renderer),
    "the SVG renderer cannot be drawn into the compositor's 2D context",
  );
}

// ── Preview and export composite the same clip through the same helpers ─────

{
  const videoEngine = read("packages/actioneditor-core/src/video/video-engine.ts");
  assert.ok(
    videoEngine.includes("setLottieFrameProvider"),
    "VideoEngine must accept an injected Lottie renderer, or the export writes a hole",
  );
  assert.ok(
    /lottieFrameProvider/.test(videoEngine) && /getActiveLottieClips/.test(videoEngine),
    "renderFrame must composite the Lottie clips that are live at this time",
  );

  const engineStore = read("packages/actioneditor-editor/stores/engine-store.ts");
  assert.ok(
    engineStore.includes("registerCanvasFrameProviders"),
    "the provider must be registered from the engine store — a headless export mounts no Preview",
  );
  const providers = read("packages/actioneditor-editor/editor/preview/frame-providers.ts");
  // Lottie draws through the clip-kind registry:
  // the providers register the built-in kinds, Lottie among them.
  assert.ok(
    providers.includes("registerBuiltinClipKinds()"),
    "registerCanvasFrameProviders must register the clip kinds, Lottie among them, not only the 3D renderer",
  );
  const builtins = read("packages/actioneditor-editor/plugins/builtin/index.ts");
  assert.ok(
    builtins.includes("registerClipKind(lottieClipKind)"),
    "the built-in kinds must include Lottie, or export draws a hole where a Lottie was",
  );
  assert.ok(
    /lottieAsPluginClip/.test(videoEngine),
    "with no injected provider, the compositor must draw a Lottie through its kind",
  );

  const canvasRenderers = read(
    "packages/actioneditor-editor/editor/preview/canvas-renderers.ts",
  );
  assert.ok(
    /drawViewportImage/.test(canvasRenderers),
    "the preview must place a Lottie with the same helper the export uses, or it drifts",
  );

  const exportEngine = read("packages/actioneditor-core/src/export/export-engine.ts");
  assert.ok(
    /getAllLottieClips\(\)/.test(exportEngine),
    "a Lottie-only project must measure as having a duration, or it exports empty",
  );
}

// ── The clips survive a save ────────────────────────────────────────────────

{
  // Graphics clips are saved by the store rather than through
  // `collectEngineProjectState`, and every load path has to hydrate them or the
  // clips come back on some routes into the editor and not others.
  const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
  assert.ok(
    /lottieClips:\s*graphicsEngine\?\.getAllLottieClips/.test(store),
    "the auto-save snapshot must include Lottie clips",
  );
  assert.equal(
    (store.match(/loadLottieClips\(/g) ?? []).length,
    (store.match(/loadStickerClips\(/g) ?? []).length,
    "every path that hydrates stickers must hydrate Lottie too",
  );
  const queue = read("lib/editor/generation-queue.ts");
  assert.ok(
    /loadLottieClips/.test(queue) && /getAllLottieClips/.test(queue),
    "a generation run borrows the editor and must put the Lottie clips back",
  );
  const project = read("packages/actioneditor-core/src/types/project.ts");
  assert.ok(
    /lottieClips\?:/.test(project),
    "the persisted Project needs somewhere to keep them",
  );
  const host = read(
    "app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
  );
  const reconstruct = read("lib/editor/reconstruct-template-graphics.ts");
  // The editor's open used a copy of its own that never put the Lottie clips
  // back, so the next save wrote the template without them.
  assert.ok(
    /reconstructTemplateGraphics\(orProject/.test(host) &&
      /orProject\.lottieClips = ext\?\.lottieClips \?\? \[\]/.test(reconstruct),
    "the editor's open must put a saved template's Lottie clips back",
  );
}

// ── Ctrl+Z has to reach it like any other graphic ───────────────────────────

{
  // A clip you can drag and resize but not undo is worse than one you cannot
  // edit at all, and the failure is silent: the entry is simply never recorded.
  const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
  assert.ok(
    /getLottieClip\(clipId\);\s*\n\s*if \(lottie\)/.test(store),
    "captureClipSnapshot must recognise a Lottie clip, or a move records no undo entry",
  );
  assert.ok(
    /replaceGraphicClip/.test(store),
    "restoring a property snapshot needs the engine's replace path, which covers every graphics kind including Lottie",
  );
  assert.equal(
    (store.match(/restoreLottieClip/g) ?? []).length,
    2,
    "undo of a delete and redo of a create both put the clip back",
  );

  const historyOrder = read("packages/actioneditor-editor/stores/history-order.ts");
  assert.ok(
    /case "lottie":/.test(historyOrder),
    "the History panel must name the edit rather than calling it 'Create clip'",
  );
}

// ── The MCP surface ─────────────────────────────────────────────────────────

{
  const tool = editorTools.find((t) => t.name === "editor_add_lottie");
  assert.ok(tool, "editor_add_lottie must be declared");
  assert.equal(tool!.runtime, "browser", "it needs the editor tab");

  const props = (
    tool!.inputSchema as {
      properties: Record<string, { enum?: string[]; description?: string }>;
    }
  ).properties;
  for (const op of ["add", "update", "remove", "list"]) {
    assert.ok(props.op.enum?.includes(op), `editor_add_lottie must offer "${op}"`);
  }
  for (const arg of ["url", "mediaId", "json", "loop", "playbackRate"]) {
    assert.ok(props[arg], `editor_add_lottie must take ${arg}`);
  }
  // Placement is a fraction of the canvas here and metres in a 3D scene; an
  // agent holding both tools has to be told which one it is looking at.
  assert.ok(
    /0\.\.1/.test(props.x.description ?? ""),
    "x must state that it is a fraction of the canvas",
  );

  const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
  assert.ok(
    relay.includes("editor_add_lottie:"),
    "editor_add_lottie needs a relay handler or the browser never hears about it",
  );

  const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
  assert.ok(
    /"lottie"\)/.test(ops) || /,\s*"lottie"\)/.test(ops),
    "editor_state must list Lottie clips, which live in the GraphicsEngine",
  );
}

console.log("lottie: all assertions passed");
