import { createTour, registerTour, type TourStep } from "../index";
import { clickAnchor, closeToolbarPanels, ensureGenerateTab } from "../tour-prelude";

const GENERATE_IMAGE_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Generate Image",
    description:
      "Turn a prompt (or reference photos) into stills that land in your library. Qwen-Image on a cloud GPU draws them.",
    position: "center",
  },
  {
    id: "open",
    target: "[data-tour='toolbar-generate']",
    title: "Open Generate",
    description: "Click Generate in the toolbar. Image is the first tab.",
    position: "bottom",
    interactive: true,
    actionLabel: "Open Generate",
    onEnter: closeToolbarPanels,
    advanceOn: "[data-tour='generate-hub-close']",
    fallbackTarget: "[data-tour='toolbar-menu']",
  },
  {
    id: "panel",
    target: "[data-tour='generate-image-panel']",
    title: "The Panel",
    description:
      "Two modes: Text and From images.",
    position: "top",
    onEnter: () => ensureGenerateTab("image", "generate-image-panel"),
  },
  {
    id: "text",
    target: "[data-tour='generate-image-tab-text']",
    title: "Text",
    description:
      "Describe the still. Qwen-Image on the cloud worker renders it; text in the image is taken seriously.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='generate-image-tab-text']"),
    onEnter: () => clickAnchor("generate-image-tab-text"),
  },
  {
    id: "refs",
    target: "[data-tour='generate-image-tab-refs']",
    title: "From Images",
    description:
      "Add 1–N photos, then describe the new scene. Picture 1 locks the person; describe setting, not a new body.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='generate-image-tab-refs']"),
    onEnter: () => clickAnchor("generate-image-tab-refs"),
  },
  {
    id: "submit",
    target: "[data-tour='generate-image-submit']",
    title: "Generate",
    description:
      "Generate or Compose. Stills save into the library folder you pick.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='generate-image-submit']"),
  },
  {
    id: "complete",
    target: null,
    title: "Stills Ready",
    description:
      "Drag generated stills onto an image or video lane, or use them as storyline start/end frames.",
    position: "center",
    onEnter: closeToolbarPanels,
  },
];

export const generateImageTour = createTour({
  id: "generate-image",
  label: "Generate Image",
  artifactHidden: true,
  steps: GENERATE_IMAGE_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "generate-image-tour-complete-v1",
  theme: { accent: "purple-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(generateImageTour);
