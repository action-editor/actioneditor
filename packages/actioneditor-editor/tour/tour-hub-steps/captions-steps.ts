import { createTour, registerTour, type TourStep } from "../index";
import { ensureClipSelected } from "../tour-prelude";

const CAPTIONS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Captions",
    description:
      "Add a Captions track from Add Track, then generate from audio with the header Caption button. This tour does not re-teach Add Track.",
    position: "center",
  },
  {
    id: "header",
    target: "[data-tour='track-caption-btn']",
    title: "Caption Button",
    description:
      "On a track header this opens Caption Generate: pick a source (whole timeline or a clip), then generate. The lane + adds a blank caption or imports a caption file.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='track-caption-btn']"),
  },
  {
    id: "style",
    target: "[data-section-id='caption-style']",
    title: "Caption Style",
    description:
      "Select a caption and use Inspector → Caption Style for fonts, highlight, and animation.",
    position: "left",
    onEnter: () => ensureClipSelected("caption"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "complete",
    target: null,
    title: "Captions Ready",
    description:
      "Generate from audio, then restyle. Bind caption text to a merge field if Bulk Generate should fill it.",
    position: "center",
  },
];

export const captionsTour = createTour({
  id: "captions",
  label: "Captions",
  steps: CAPTIONS_STEPS,
  storageKey: "captions-tour-complete-v1",
  theme: { accent: "amber-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(captionsTour);
