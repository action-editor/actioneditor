import { createTour, registerTour, type TourStep } from "../index";

const TEMPLATES_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Templates",
    description:
      "The open file is a template. Switch templates from the name on the left of the toolbar. Open templates are tabs above the preview, each with its sizes.",
    position: "center",
  },
  {
    id: "switcher",
    target: "[data-tour='project-switcher']",
    title: "Template Switcher",
    description:
      "Click the current name to browse, open, clone, delete, or start a new template. Save keeps your changes to the open one.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='project-switcher']"),
  },
  {
    id: "ratios",
    target: "[data-tour='aspect-ratio-bar']",
    title: "Aspect Ratios",
    description:
      "When this template has sizes, switch 9:16 / 16:9 / 1:1 here. Bind the same merge keys on each so one Merge Data row fills every size.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='aspect-ratio-bar']"),
  },
  {
    id: "complete",
    target: null,
    title: "Templates Ready",
    description:
      "Assign each ratio in pipeline Bulk Generate → templates by ratio. The Bulk Generate walkthrough covers the table.",
    position: "center",
  },
];

export const templatesTour = createTour({
  id: "templates",
  label: "Templates",
  steps: TEMPLATES_STEPS,
  storageKey: "templates-tour-complete-v1",
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(templatesTour);
