import { createTour, registerTour, type TourStep } from "../index";
import { openInspectorSection } from "../../editor/inspector/open-section";

const PRESENTER_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Presenter",
    description:
      "A presenter is a talking character on its own track. Add the track first (see Tracks), then finish setup in the Inspector — this tour does not re-teach Add Track.",
    position: "center",
  },
  {
    id: "inspector",
    target: "[data-section-id='presenter-add']",
    title: "Add Presenter",
    description:
      "Inspector → Add AI Presenter: pick a character from the pipeline kit, write a script, choose a voice, then bake.",
    position: "left",
    onEnter: () => openInspectorSection("presenter-add"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "complete",
    target: null,
    title: "Presenter Ready",
    description:
      "Lane + can also open this Inspector section or start a local talking portrait.",
    position: "center",
  },
];

export const presenterTour = createTour({
  id: "presenter",
  label: "Presenter",
  steps: PRESENTER_STEPS,
  storageKey: "presenter-tour-complete-v1",
  theme: { accent: "cyan-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(presenterTour);
