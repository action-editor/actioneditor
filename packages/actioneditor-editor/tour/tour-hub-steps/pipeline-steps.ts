import { createTour, registerTour, type TourStep } from "../index";
import { ensurePipelineOpen, ensurePublishPanel, isGuest, noPipelines, openPipelinesSection } from "../tour-prelude";

const PIPELINE_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Set Up Your Content Pipeline",
    description:
      "A pipeline turns source footage into finished, scheduled posts. Three drawer tabs — Sources, Generate, Publish — and what is coming next shows under Upcoming in the bottom bar.",
    position: "center",
  },
  {
    id: "pipeline-sidebar",
    target: "#rail-section-pipelines",
    title: "Pipeline Rail",
    description:
      "The rail's Pipelines section. Each colored badge is a pipeline; the color is its place in the list, not its name. Click a badge to open it, click it again to close it. Collapse its panel with the arrow at the top.",
    tips: ["One pipeline per content strategy, client, or niche"],
    position: "right",
    fallbackTarget: "[data-tour='pipeline-sidebar']",
    onEnter: openPipelinesSection,
  },
  {
    id: "new-pipeline",
    target: "[data-tour='new-pipeline-btn']",
    title: "Create a Pipeline",
    description:
      "The + under the badges makes a new pipeline. Give it a name, then configure sources, generation, and publishing.",
    position: "right",
    onEnter: openPipelinesSection,
  },
  {
    id: "pipeline-drawer",
    target: "[data-tour='pipeline-drawer']",
    title: "Pipeline Workspace",
    description:
      "With a pipeline selected, this panel opens next to the rail. Settings auto-save as you edit.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen(),
  },
  {
    id: "sources-tab",
    artifact: { description: "Pick footage from This computer. To reuse the same sources on another pipeline, duplicate the pipeline.", tips: ["Transcribe media to unlock AI clip analysis"] },
    target: "[data-tour='pipeline-tab-sources']",
    title: "1. Sources",
    description:
      "Pick footage from This computer, My Files, or HighLevel. To reuse the same sources on another pipeline, duplicate the pipeline.",
    tips: [
      "Transcribe media to unlock AI clip analysis",
    ],
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("sources"),
  },
  {
    id: "generate-tab",
    target: "[data-tour='pipeline-tab-generate']",
    title: "2. Generate",
    description:
      "Templates come first: one per size, in groups. Open Merge fields on a group to edit its Merge Data rows. Below them, Auto generation finds clip ideas in your transcribed sources and fills the templates.",
    tips: [
      "Set clip length, then click Generate Ideas Now",
      "Assign a template per size on the selected group, then Generate",
    ],
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePipelineOpen("generate"),
  },
  {
    id: "publish-tab",
    artifact: { description: "To Review lists the videos you made, kept in this browser with their title, description and hashtags: click one to open it. Download them and post them yourself, or post them from actioneditor.com." },
    target: "[data-tour='pipeline-tab-publish']",
    title: "3. Publish",
    description:
      "Publish settings hold the Auto post times and Publishing Profiles (captions and privacy per platform). AI settings write titles and descriptions. To Review lists the clips waiting on you: click one to open it, then press Approve or Post now. The X rejects it.",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePublishPanel("review"),
  },
  {
    id: "uniqueness",
    artifactSkip: true,
    target: "[data-tour='pipeline-uniqueness']",
    title: "Uniqueness",
    description:
      "Under Publish settings, below Publishing Profiles. It controls how strictly this pipeline avoids repeating the same clip when auto-posting (strictest / strict / generative / off).",
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePublishPanel("settings"),
  },
  {
    id: "generate-social",
    target: "[data-tour='pipeline-generate-social-posts']",
    title: "Generate Social Posts",
    description:
      "Under AI settings, load the writing model, then generate titles, descriptions, and hashtags for the clips with no copy yet. Results stay in To Review; Auto posting sends them after QC if it is on.",
    position: "right",
    skipIf: () => isGuest() || noPipelines(),
    onEnter: () => ensurePublishPanel("ai"),
    fallbackTarget: "[data-tour='publish-panel-ai']",
  },
  {
    id: "schedule-panel",
    target: "[data-tour='status-bar']",
    title: "What Happens After Approve",
    description:
      "An approved post takes the next posting time from Publish settings. Without posting times it waits under Publish → Approved until you post it or pick a time. Everything that is coming is under Upcoming in the bottom bar; what went out is under Past posts.",
    position: "top",
    skipIf: isGuest,
  },
  {
    id: "complete",
    artifact: { description: "That's the loop: sources, generate, review, download. Select or create a pipeline in the left rail to get started." },
    target: null,
    title: "Pipeline Ready!",
    description:
      "That's the loop: sources, generate, review, schedule. Select or create a pipeline in the left rail to get started.",
    position: "center",
  },
];

export const pipelineTour = createTour({
  id: "pipeline",
  label: "Set Up a Pipeline",
  steps: PIPELINE_STEPS,
  storageKey: "pipeline-tour-complete-v4",
  theme: { accent: "blue-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(pipelineTour);
