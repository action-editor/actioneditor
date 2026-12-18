import { createTour, registerTour, type TourStep } from "../index";
import { ensurePipelineOpen, noPipelines, openPipelinesSection } from "../tour-prelude";

const AVATARS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Avatars",
    description:
      "Avatar kits live on a pipeline's Sources tab. Tick which characters this pipeline may use, then presenters and storylines can pick them.",
    position: "center",
  },
  {
    id: "open",
    target: "#rail-section-pipelines",
    title: "Open a Pipeline",
    description:
      "Sources shows the avatars kit of one pipeline: select one in the left rail, or press Next and we'll open your first one (or make one, if you have none).",
    position: "right",
    interactive: true,
    fallbackTarget: "[data-tour='pipeline-sidebar']",
    advanceOn: "[data-tour='pipeline-drawer']",
    onEnter: openPipelinesSection,
  },
  {
    id: "section",
    target: "[data-tour='pipeline-avatars']",
    title: "Avatar Kit",
    description:
      "Add or share an avatar, then tick it for this pipeline. Shared ones are listed too.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("sources"),
  },
  {
    id: "complete",
    target: null,
    title: "Cast Ready",
    description:
      "Generate Video storylines and Presenter clips read this kit.",
    position: "center",
  },
];

export const avatarsTour = createTour({
  id: "avatars",
  label: "Avatars",
  steps: AVATARS_STEPS,
  storageKey: "avatars-tour-complete-v1",
  theme: { accent: "cyan-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(avatarsTour);
