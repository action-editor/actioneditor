import { createTour, registerTour, type TourStep } from "../index";
import { ensurePipelineOpen, noPipelines, openPipelinesSection } from "../tour-prelude";

const AUTO_CLIP_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Auto-Clip and Auto Generation",
    description:
      "Select documents, photos, and footage on Sources. Auto, or Generate Ideas Now, turns them into template groups and starts generating: slideshows from documents and photos, clips from footage.",
    position: "center",
  },
  {
    id: "pipeline-sidebar",
    target: "#rail-section-pipelines",
    title: "Open a Pipeline",
    description:
      "Auto generation runs inside a pipeline: select one in the left rail, or press Next and we'll open your first one (or make one, if you have none).",
    position: "right",
    interactive: true,
    fallbackTarget: "[data-tour='pipeline-sidebar']",
    advanceOn: "[data-tour='pipeline-drawer']",
    onEnter: openPipelinesSection,
  },
  {
    id: "sources-tab",
    target: "[data-tour='pipeline-tab-sources']",
    title: "Add sources",
    description:
      "On Sources, select PDFs, text, photos, and/or long-form footage. Photos become albums or decorate slideshows. Footage is clipped after a transcript.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("sources"),
  },
  {
    id: "clip-ideas",
    artifact: { description: "On Generate, click Generate Ideas Now (or leave Auto on while this tab is open). Claude writes the ideas: documents and photos become slideshow groups; footage becomes clip-idea groups.", tips: ["Ideas per run is the budget for each Auto wake (documents and photos first, then footage)", "Karaoke captions (Generate settings) add word highlighting when a clip or generated voice has audio"] },
    target: "[data-tour='clip-ideas-generate']",
    title: "Generate Ideas → Groups",
    description:
      "On Generate, click Generate Ideas Now (or leave Auto on). Documents and photos become slideshow or storyline groups; footage becomes clip-idea groups. Load Model gets the writing model ready in this tab.",
    tips: [
      "Load a model to outline and write bullets in this tab",
      "Ideas per run is the budget for each Auto wake (documents and photos first, then footage)",
      "Karaoke captions (Generate settings) add word highlighting when a clip or generated voice has audio",
    ],
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("generate"),
  },
  {
    id: "handoff",
    artifact: { description: "Each idea is a template group. Groups show up as soon as they are outlined. Stills attach next, then generate. Finished videos land in Publish for review and download." },
    target: null,
    title: "Groups appear, then generate",
    description:
      "Each idea is a template group. Groups show up as soon as they are outlined. Stills attach next, then generate. Finished videos land in Publish for review, then Schedule.",
    position: "center",
  },
  {
    id: "complete",
    target: null,
    title: "Sources → Auto or Now → groups generate",
    description:
      "That's the flow: Sources → Auto or Generate Ideas Now → outline, bullets, stills → groups appear and start generating → Publish.",
    position: "center",
  },
];

export const autoClipTour = createTour({
  id: "auto-clip",
  label: "Auto-Clip Long Videos",
  steps: AUTO_CLIP_STEPS,
  storageKey: "auto-clip-tour-complete-v3",
  theme: { accent: "blue-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(autoClipTour);
