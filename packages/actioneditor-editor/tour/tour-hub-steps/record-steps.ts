import { createTour, registerTour, type TourStep } from "../index";
import { openInspectorSection } from "../../editor/inspector/open-section";
import { ensurePipelineOpen, noPipelines } from "../tour-prelude";

const RECORD_STEPS: TourStep[] = [
  {
    id: "welcome",
    artifact: { title: "Record", description: "Get footage in from this computer: Record (mic / cam / screen) opens the recorder on actioneditor.com, and Add your recording brings the saved take in." },
    target: null,
    title: "Record & Cloud Sources",
    description:
      "Get footage in without leaving the editor: Record (mic / cam / screen) and Cloud Sources (HighLevel, My Files).",
    position: "center",
  },
  {
    id: "inspector",
    artifact: { description: "With no clip selected, the Inspector still shows Media Library and Record." },
    target: "[data-tour='inspector']",
    title: "Inspector Assets",
    description:
      "With no clip selected, the Inspector still shows Media Library, Record, and Cloud Sources.",
    position: "left",
    onEnter: () => openInspectorSection("record"),
  },
  {
    id: "cloud",
    artifactSkip: true,
    target: "[data-section-id='cloud-sources']",
    title: "Cloud Sources",
    description:
      "Browse HighLevel and shared storage, and pick upload destinations.",
    position: "left",
    onEnter: () => openInspectorSection("cloud-sources"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "pipeline-record",
    target: "[data-tour='media-record']",
    title: "Pipeline Record",
    description:
      "On Sources, Record opens the same recorder and can file the take into this pipeline's kit.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("sources"),
  },
  {
    id: "storage-connect",
    target: "[data-tour='storage-connect']",
    title: "Connect HighLevel",
    description:
      "If no account is linked yet, connect from this Add source row (or HighLevel Settings on /ext/settings).",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='storage-connect']"),
    onEnter: () => ensurePipelineOpen("sources"),
  },
  {
    id: "complete",
    target: null,
    title: "Sources Ready",
    description:
      "Record or import, then transcribe on Sources to unlock Clip Ideas.",
    position: "center",
  },
];

export const recordTour = createTour({
  id: "record",
  label: "Record & Cloud Sources",
  steps: RECORD_STEPS,
  storageKey: "record-tour-complete-v1",
  theme: { accent: "red-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(recordTour);
