import { createTour, registerTour, type TourStep } from "../index";
import { ensurePipelineOpen, noPipelines, openPipelinesSection } from "../tour-prelude";

const OBJECTS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "3D Objects",
    description:
      "Object kits live on a pipeline's Sources tab — props and meshes storylines and 3D tracks can reuse.",
    position: "center",
  },
  {
    id: "open",
    target: "#rail-section-pipelines",
    title: "Open a Pipeline",
    description:
      "Sources shows the objects kit of one pipeline: select one in the left rail, or press Next and we'll open your first one (or make one, if you have none).",
    position: "right",
    interactive: true,
    fallbackTarget: "[data-tour='pipeline-sidebar']",
    advanceOn: "[data-tour='pipeline-drawer']",
    onEnter: openPipelinesSection,
  },
  {
    id: "section",
    target: "[data-tour='pipeline-objects']",
    title: "Object Kit",
    description:
      "Add or share an object, then tick it for this pipeline. Generate mesh from a still when the worker is ready.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("sources"),
  },
  {
    id: "complete",
    target: null,
    title: "Props Ready",
    description:
      "3D Object tracks and storyline scenes read this kit.",
    position: "center",
  },
];

export const objectsTour = createTour({
  id: "objects",
  label: "3D Objects",
  steps: OBJECTS_STEPS,
  accountOnly: true,
  storageKey: "objects-tour-complete-v1",
  theme: { accent: "teal-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(objectsTour);
