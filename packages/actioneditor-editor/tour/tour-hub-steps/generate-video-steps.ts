import { createTour, registerTour, type TourStep } from "../index";
import { clickAnchor, closeToolbarPanels, ensureGenerateTab } from "../tour-prelude";

const GENERATE_VIDEO_STEPS: TourStep[] = [
  {
    id: "welcome",
    artifact: { description: "AI video is made in our Hugging Face Space. Here, Local adds a camera move to a still, drawn in this browser." },
    target: null,
    title: "Generate Video",
    description:
      "This is the AI-video path: a storyline (cast, scenes, queue) on the cloud worker, a street interview, or Local camera moves drawn in this browser.",
    position: "center",
  },
  {
    id: "open",
    target: "[data-tour='toolbar-generate']",
    title: "Open Generate",
    description:
      "Video is the second tab of Generate. Press Open Generate and we'll go there.",
    position: "bottom",
    actionLabel: "Open Generate",
    onEnter: closeToolbarPanels,
    fallbackTarget: "[data-tour='toolbar-menu']",
  },
  {
    id: "panel",
    artifactSkip: true,
    target: "[data-tour='generate-video-panel']",
    title: "Storyline, Interview, Local",
    description:
      "Storyline is the saved unit — scenes, cast, and a render queue. Street Interview films two people talking. Local adds a camera move to a still in this browser. My GPU uses your own machine.",
    position: "top",
    onEnter: () => ensureGenerateTab("video", "generate-video-panel"),
  },
  {
    id: "storyline",
    target: "[data-tour='generate-video-tab-storyline']",
    title: "Storyline",
    description:
      "Pick or create a storyline, cast avatars/objects, add scenes, then queue renders. The same builder lives under pipeline Sources as a shortcut in.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='generate-video-tab-storyline']"),
    onEnter: () => clickAnchor("generate-video-tab-storyline"),
  },
  {
    id: "builder",
    target: "[data-tour='generate-video-storyline']",
    title: "Scenes & Queue",
    description:
      "Each scene has start/end stills and a prompt. Queue renders on the worker; the Devices panel shows which machine is busy.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='generate-video-storyline']"),
  },
  {
    id: "local",
    target: "[data-tour='generate-video-tab-local']",
    title: "Local",
    description:
      "Adds a camera move to a still in this browser, with no queue and no cloud worker. Pick the still from Sources or your library, or upload one.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='generate-video-tab-local']"),
    onEnter: () => clickAnchor("generate-video-tab-local"),
  },
  {
    id: "complete",
    target: null,
    title: "Videos in the Library",
    description:
      "Finished clips land in your library. Drop them on a video lane or bind them as Merge Data footage.",
    position: "center",
    onEnter: closeToolbarPanels,
  },
];

export const generateVideoTour = createTour({
  id: "generate-video",
  label: "Generate Video",
  steps: GENERATE_VIDEO_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "generate-video-tour-complete-v1",
  theme: { accent: "blue-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(generateVideoTour);
