/**
 * Browser bundle entry for the Inspector graphic-type-switcher UI test.
 *
 * Mounts the real InspectorPanel against the real project and UI stores, with a
 * real GraphicsEngine behind them. The editor route itself needs a
 * signed-in session, which a test cannot get, so this mounts the panel
 * directly instead — everything below the route (selection, the store action,
 * the engine maps) is the production code.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import messages from "../../lib/i18n/messages/en";
import { GraphicsEngine } from "../../packages/actioneditor-core/src/graphics/graphics-engine";
import { InspectorPanel } from "../../packages/actioneditor-editor/editor/InspectorPanel";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useUIStore } from "../../packages/actioneditor-editor/stores/ui-store";

/** Where the clip with this id lives, as the Inspector resolves it. */
function graphicKindOf(clipId: string): string | null {
  const engine = useEngineStore.getState().getGraphicsEngine();
  if (!engine) return null;
  if (engine.getShapeClip(clipId)) return "shape";
  if (engine.getSVGClip(clipId)) return "svg";
  if (engine.getStickerClip(clipId)) return "sticker";
  if (engine.getLottieClip(clipId)) return "lottie";
  return null;
}

/**
 * Put a selected shape clip in front of a mounted Inspector.
 *
 * Only the GraphicsEngine is installed rather than running the engine store's
 * full `initialize()`: the graphics path needs no video decode, audio graph or
 * export pipeline, and those are what make initialization slow and flaky.
 */
async function mountWithShape(): Promise<string> {
  useEngineStore.setState({ graphicsEngine: new GraphicsEngine() });

  const store = useProjectStore.getState();
  const before = store.project.timeline.tracks;
  await store.addTrack("graphics", 0);
  const track = useProjectStore
    .getState()
    .project.timeline.tracks.find(
      (t) => t.type === "graphics" && !before.some((b) => b.id === t.id),
    );
  if (!track) throw new Error("no graphics track");

  const shape = useProjectStore.getState().createShapeClip(track.id, 0, "star");
  if (!shape) throw new Error("no shape clip");

  useUIStore.getState().select({ type: "shape-clip", id: shape.id });

  const host = document.createElement("div");
  host.id = "inspector-host";
  document.body.appendChild(host);
  // The panel's text comes from use-intl, as it does under the app's layout.
  createRoot(host).render(
    React.createElement(
      IntlProvider,
      // Children go in the third argument; the cast covers the props type, which lists them as required.
      { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
      React.createElement(InspectorPanel),
    ),
  );

  return shape.id;
}

declare global {
  interface Window {
    __inspectorGraphicTest: {
      mountWithShape: typeof mountWithShape;
      graphicKindOf: typeof graphicKindOf;
      undo: () => Promise<unknown>;
      redo: () => Promise<unknown>;
      shapeTypeOf: (clipId: string) => string | undefined;
      sidebandIds: () => string[];
    };
  }
}

window.__inspectorGraphicTest = {
  mountWithShape,
  graphicKindOf,
  undo: () => Promise.resolve(useProjectStore.getState().undo()),
  redo: () => Promise.resolve(useProjectStore.getState().redo()),
  shapeTypeOf: (clipId) =>
    useEngineStore.getState().getGraphicsEngine()?.getShapeClip(clipId)
      ?.shapeType,
  sidebandIds: () => {
    const project = useProjectStore.getState().project as unknown as {
      _shotstack?: { shapeClipData?: Record<string, unknown> };
    };
    return Object.keys(project._shotstack?.shapeClipData ?? {});
  },
};
