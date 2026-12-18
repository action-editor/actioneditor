import { createTour, registerTour, type TourStep } from "../index";
import { ensurePipelineOpen, noPipelines, openPipelinesSection } from "../tour-prelude";

const BULK_GENERATE_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Bulk Generate Videos",
    description:
      "Bulk Generate is one template per aspect ratio. Each Merge Data row becomes a video. Open Merge fields on a group to edit that table — CSV is how you import or export it, not the planner itself.",
    position: "center",
  },
  {
    id: "pipeline-sidebar",
    target: "#rail-section-pipelines",
    title: "Open a Pipeline",
    description:
      "Bulk Generate belongs to a pipeline: select one in the left rail, or press Next and we'll open your first one (or make one, if you have none).",
    position: "right",
    interactive: true,
    fallbackTarget: "[data-tour='pipeline-sidebar']",
    advanceOn: "[data-tour='pipeline-drawer']",
    onEnter: openPipelinesSection,
  },
  {
    id: "generate-tab",
    target: "[data-tour='pipeline-tab-generate']",
    title: "The Generate Tab",
    description:
      "Open Generate in the pipeline workspace. The Bulk Generate planner is on this tab.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("generate"),
  },
  {
    id: "planner",
    target: "[data-tour='bulk-generate']",
    title: "Templates + Merge Data",
    description:
      "Assign sizes at the top of Templates, then expand a group and pick or create a template per ratio. Check groups, sizes, or individual templates and Generate All Selected Templates. Open Merge fields to fill rows. Bind clips to {{KEY}} columns in the editor so each row fills both 9:16 and 16:9.",
    tips: [
      "CSV import/export is in Merge fields",
      "Liked clips can fill footage columns from that modal",
      "Optional folders nest groups for a series — drag the grip to reorder (touch holds the same handle); a leaf is still one template per size",
    ],
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("generate"),
  },
  {
    id: "handoff",
    target: null,
    title: "Rendering & Review",
    description:
      "When you generate, each row renders in your browser (keep the tab open). Finished videos land in Publish, ready to approve and schedule.",
    position: "center",
  },
  {
    id: "complete",
    target: null,
    title: "Batch Away!",
    description:
      "That's Bulk Generate — one template per ratio, many Merge Data rows. Open Merge fields to import a CSV or reuse a past supply.",
    position: "center",
  },
];

export const bulkGenerateTour = createTour({
  id: "bulk-generate",
  label: "Bulk Generate Videos",
  steps: BULK_GENERATE_STEPS,
  storageKey: "bulk-generate-tour-complete-v2",
  theme: { accent: "blue-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(bulkGenerateTour);
