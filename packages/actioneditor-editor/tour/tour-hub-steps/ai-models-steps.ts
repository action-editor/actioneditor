import { useSettingsStore } from "../../stores/settings-store";
import { createTour, registerTour, type TourStep } from "../index";

const openAiModels = () => useSettingsStore.getState().openSettings("ai-models");
const closeSettings = () => useSettingsStore.getState().closeSettings();

const AI_MODELS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Choose Your AI Models",
    description:
      "The app runs AI models in your browser. One model does everything, unless you give a task its own: Clipping, Content Writing, or SVG Graphics.",
    position: "center",
  },
  {
    id: "open-ai-models",
    target: "[data-tour='settings-btn']",
    title: "Open AI Models",
    description:
      "Settings is the gear (or under More / hamburger on compact layouts). Press Open Settings and we'll go to its AI Models tab.",
    position: "bottom",
    actionLabel: "Open Settings",
    onEnter: closeSettings,
    fallbackTarget: "[data-tour='toolbar-more'], [data-tour='toolbar-menu']",
  },
  {
    id: "panel-overview",
    target: "[data-tour='ai-models-panel']",
    title: "One Model, or One per Task",
    description:
      "The first picker sets the model Generate, the AI Director, and every task use. Further down, Clipping, Content Writing, and SVG Graphics can each have their own. Larger models write better but need more memory. Choices save per device.",
    tips: [
      "\"Heavy for this device\" warns when a model may be too large",
      "Load Model downloads a model up front, so the first use does not wait",
    ],
    position: "top",
    onEnter: openAiModels,
  },
  {
    id: "reset",
    target: "[data-tour='ai-models-reset']",
    title: "Reset Anytime",
    description:
      "Reset tasks to the primary gives every task the main model again.",
    position: "top",
    onEnter: openAiModels,
  },
  {
    id: "complete",
    target: null,
    title: "You're in Control",
    description:
      "Pick smaller models on a lighter device and larger ones on a powerful one. With your own Claude, OpenAI, or Gemini key you can use those instead.",
    position: "center",
    onEnter: closeSettings,
  },
];

export const aiModelsTour = createTour({
  id: "ai-models",
  label: "Choose AI Models",
  artifactHidden: true,
  steps: AI_MODELS_STEPS,
  onEnd: closeSettings,
  storageKey: "ai-models-tour-complete-v2",
  theme: { accent: "purple-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(aiModelsTour);
