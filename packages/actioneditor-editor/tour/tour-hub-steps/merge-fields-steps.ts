import { createTour, registerTour, type TourStep } from "../index";
import { ensureClipSelected, ensurePipelineOpen, noPipelines } from "../tour-prelude";

const MERGE_FIELDS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Merge Fields",
    description:
      "Bind a clip to {{KEY}} so Bulk Generate can fill it from a table row. Same key on 9:16 and 16:9. This complements Bulk Generate — it does not replace it.",
    position: "center",
  },
  {
    id: "bind",
    target: "[data-tour='merge-field']",
    title: "Bind a Clip",
    description:
      "Select a text or media clip. Inspector → Merge field turns the authored value into a column. Blank cells keep the authored fallback.",
    position: "left",
    onEnter: () => ensureClipSelected(),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "row-picker",
    target: "[data-tour='merge-row-picker']",
    title: "Preview a Row",
    description:
      "Load one Merge Data row onto the canvas to judge real footage length. Save still writes tokens, not that row's URLs.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='merge-row-picker']"),
  },
  {
    id: "bulk",
    target: "[data-tour='bulk-generate']",
    title: "Merge Data Table",
    description:
      "On Generate, open Merge fields on a group. That table is one row per video. Each CSV or JSON supply is kept in history so you can regenerate it.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("generate"),
  },
  {
    id: "complete",
    target: null,
    title: "Fields Bound",
    description:
      "Bind once per ratio template, fill the table, then Bulk Generate.",
    position: "center",
  },
];

export const mergeFieldsTour = createTour({
  id: "merge-fields",
  label: "Merge Fields",
  steps: MERGE_FIELDS_STEPS,
  storageKey: "merge-fields-tour-complete-v1",
  theme: { accent: "amber-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(mergeFieldsTour);
