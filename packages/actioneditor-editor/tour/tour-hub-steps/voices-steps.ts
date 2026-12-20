import { createTour, registerTour, type TourStep } from "../index";
import { closeToolbarPanels, ensureGenerateTab } from "../tour-prelude";

const VOICES_STEPS: TourStep[] = [
  {
    id: "welcome",
    artifact: { description: "Preview Kokoro voices and tick a kit for the open pipeline." },
    target: null,
    title: "Voices",
    description:
      "Preview Kokoro voices and your clones, tick a kit for the open pipeline, or record a sample to clone.",
    position: "center",
  },
  {
    id: "open",
    target: "[data-tour='toolbar-generate']",
    title: "Open Generate",
    description:
      "Voice is the third tab of Generate. Press Open Generate and we'll go there.",
    position: "bottom",
    actionLabel: "Open Generate",
    onEnter: closeToolbarPanels,
    fallbackTarget: "[data-tour='toolbar-menu']",
  },
  {
    id: "panel",
    artifact: { description: "Select a pipeline to choose which voices it draws from. You can still preview voices without one." },
    target: "[data-tour='voices-panel']",
    title: "The Voices Panel",
    description:
      "Select a pipeline to choose which voices it draws from. You can still preview and clone without one.",
    position: "top",
    onEnter: () => ensureGenerateTab("voice", "voices-panel"),
  },
  {
    id: "preview",
    artifact: { title: "Preview & Kit", description: "Type a line and Play. Tick the Kokoro voices this pipeline should draw from." },
    target: "[data-tour='voices-preview']",
    title: "Preview, Kit, Clones",
    description:
      "Type a line and Play. Tick Kokoro or clone voices for this pipeline. Record a sample to create a clone.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='voices-preview']"),
  },
  {
    id: "complete",
    target: null,
    title: "Voices Ready",
    description:
      "Pipeline voiceovers and presenters use the kit you ticked here.",
    position: "center",
    onEnter: closeToolbarPanels,
  },
];

export const voicesTour = createTour({
  id: "voices",
  label: "Voices",
  steps: VOICES_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "voices-tour-complete-v1",
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(voicesTour);
