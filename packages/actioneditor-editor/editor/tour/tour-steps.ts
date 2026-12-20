import type { TourStep } from "../../tour";
import {
  closePipelineDrawer,
  closeSourcePreview,
  ensurePipelineOpen,
  ensurePreviewPane,
  ensureSourcePreviewOpen,
  hasSpeechFile,
  openPipelinesSection,
  SPEECH_FILE_PREVIEW,
} from "../../tour/tour-prelude";
import { useUIStore } from "../../stores/ui-store";

export type { TourStep };

/** The Sources tab with no preview over it: Back from the preview's steps leaves one open. */
function showSources() {
  closeSourcePreview();
  ensurePipelineOpen("sources");
}

const inPreview = (anchor: string) => `[data-tour='source-file-preview'] [data-tour='${anchor}']`;

/**
 * "Learn the Editor", in the order work happens: a pipeline, its sources, what
 * the preview does with a video (transcribe, vision index, clip from the
 * words), template groups on Generate, then the timeline. A guest gets it on
 * the first visit; an account gets it after the Welcome tour.
 *
 * A step whose element is not on the page shows in the middle of the screen,
 * so the tour still reads straight through with no files or no pipeline.
 */
export const TOUR_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Welcome to the Editor",
    description:
      "A two-minute walk through the order you'll work in: a pipeline, its sources, clips from your videos, templates, then the timeline. Close it any time with the X or Esc; the help button (bottom right) starts it again.",
    position: "center",
  },
  {
    id: "pipelines",
    target: "#rail-section-pipelines",
    title: "1. Pipelines",
    description:
      "Everything starts with a pipeline: the footage, templates and posting for one show, brand or client. Each badge here is a pipeline; the + under them makes a new one. Click a badge, or press Next and we'll open your first one (or make it, if you have none).",
    position: "right",
    interactive: true,
    skipIf: () => !document.querySelector("[data-tour='pipeline-sidebar']"),
    fallbackTarget: "[data-tour='pipeline-sidebar']",
    advanceOn: "[data-tour='pipeline-drawer']",
    onEnter: openPipelinesSection,
  },
  {
    id: "sources",
    artifact: { description: "The pipeline opens here. Its Sources tab is what it works from: videos, audio, photos and documents from this computer." },
    target: "[data-tour='pipeline-drawer']",
    title: "2. Sources",
    description:
      "The pipeline opens here. Its Sources tab is what it works from: videos, audio, photos, documents, RSS feeds and websites.",
    position: "right",
    onEnter: showSources,
  },
  {
    id: "add-files",
    target: "[data-tour='add-source-files']",
    title: "Add your videos",
    description:
      "Add files puts videos from this computer into the pipeline.",
    position: "right",
    interactive: true,
    onEnter: showSources,
    skipIf: () => !document.querySelector("[data-tour='add-source-files']"),
  },
  {
    id: "open-preview",
    target: SPEECH_FILE_PREVIEW,
    title: "Open a video",
    description:
      "The eye on a file opens its preview. That's where you transcribe it, index it and cut clips from it. Click it, or press Next and we'll open this one.",
    position: "right",
    interactive: true,
    onEnter: showSources,
    advanceOn: "[data-tour='source-file-preview']",
    onComplete: () => ensureSourcePreviewOpen(),
    skipIf: () => !hasSpeechFile(),
  },
  {
    id: "transcribe",
    target: inPreview("transcribe"),
    // Already transcribed: the button is gone and its words are there.
    fallbackTarget: inPreview("source-transcript-words"),
    title: "3. Transcribe",
    description:
      "Click Transcribe to turn the speech into words with times. It runs in this browser tab (the first time it asks to download the speech model), and the words fill the column on the left as they come in. Leave it running and carry on.",
    position: "bottom",
    interactive: true,
    onEnter: () => ensurePreviewPane("transcript"),
    skipIf: () => !hasSpeechFile(),
  },
  {
    id: "vision-index",
    target: inPreview("vision-index"),
    title: "4. Vision Index",
    description:
      "Index this video finds faces, objects, on-screen text and look-alike shots, so you can search the footage (\"red car\", \"whiteboard\") and see what's in each moment. It runs in this tab too.",
    position: "bottom",
    interactive: true,
    onEnter: () => ensurePreviewPane("vision"),
    skipIf: () => !hasSpeechFile(),
  },
  {
    id: "clip-from-words",
    target: inPreview("source-transcript-words"),
    fallbackTarget: inPreview("transcribe"),
    title: "5. Clip from the words",
    description:
      "Once it's transcribed, click a word and drag across the words you want. The part you picked lights up on the timeline above; then press Next.",
    position: "left",
    interactive: true,
    onEnter: () => ensurePreviewPane("transcript"),
    skipIf: () => !hasSpeechFile(),
  },
  {
    id: "clip-selection",
    target: inPreview("vision-selection"),
    title: "Clip it",
    description:
      "Clip makes the part you picked a template group on the Generate tab, with a template for each size the pipeline makes. Add to timeline puts it on the template that's open instead.",
    position: "bottom",
    interactive: true,
    onEnter: () => ensureSourcePreviewOpen(),
    skipIf: () => !hasSpeechFile() || !document.querySelector(inPreview("vision-selection")),
  },
  {
    id: "generate-templates",
    target: "[data-tour='templates-section']",
    title: "6. Generate: template groups",
    description:
      "The Generate tab holds the pipeline's templates. A template group is one video in every size the pipeline posts (9:16, 1:1, 16:9…), one template per size. Clips you cut land here as groups.",
    position: "right",
    onEnter: () => {
      closeSourcePreview();
      ensurePipelineOpen("generate");
    },
  },
  {
    id: "sizes",
    target: "[data-tour='template-sizes']",
    title: "Sizes",
    description:
      "Pick the sizes this pipeline makes: 9:16 for Reels, TikTok and Shorts, 1:1, 16:9 and more. Every group gets a template slot for each size.",
    position: "right",
    interactive: true,
    onEnter: () => ensurePipelineOpen("generate"),
    skipIf: () => !document.querySelector("[data-tour='template-sizes']"),
  },
  {
    id: "new-group",
    target: "[data-tour='template-group-new']",
    title: "New template group",
    description:
      "New adds an empty group. Folder keeps a series of groups together.",
    position: "right",
    interactive: true,
    onEnter: () => ensurePipelineOpen("generate"),
    skipIf: () => !document.querySelector("[data-tour='template-group-new']"),
  },
  {
    id: "new-template",
    target: "[data-tour='template-blank']",
    title: "New template",
    description:
      "Inside a group, Blank at a size makes a new template at that size and opens it on the timeline. Or load one you already have from the list above it.",
    position: "right",
    interactive: true,
    onEnter: () => ensurePipelineOpen("generate"),
    skipIf: () => !document.querySelector("[data-tour='template-blank']"),
  },
  {
    id: "auto-generation",
    target: "[data-tour='auto-generation']",
    title: "Auto generation",
    description:
      "Below the templates, Auto generation finds clip ideas in your transcribed sources and fills the templates for you, on a schedule or when you click Generate Ideas Now.",
    position: "right",
    onEnter: () => ensurePipelineOpen("generate"),
    skipIf: () => !document.querySelector("[data-tour='auto-generation']"),
  },
  {
    id: "timeline",
    target: "[data-tour='timeline']",
    title: "7. The timeline",
    description:
      "The open template is laid out here. Drag a clip to move it, drag its edges to trim.",
    tips: ["S splits at the playhead", "Space plays and pauses", "Scroll to zoom"],
    position: "top",
    onEnter: () => {
      closeSourcePreview();
      closePipelineDrawer();
    },
  },
  {
    id: "add-track",
    target: "[data-tour='add-track']",
    title: "Add a track",
    description:
      "A track is a lane: Video, Audio, Image, Text, Graphics, Captions, Presenter, 3D and Background. You can have several of one type.",
    position: "bottom",
    interactive: true,
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
  },
  {
    id: "lane-plus",
    target: "[data-tour='track-add']",
    title: "Add to a lane",
    description:
      "The + on a lane adds to that lane at the playhead; each type has its own menu. You can also drag a file from Sources or the Media Library onto a lane.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='track-add']"),
  },
  {
    id: "preview",
    target: "[data-tour='preview']",
    title: "Preview",
    description: "Plays the template as you edit. Click a layer here to select it and drag it into place.",
    position: "left",
  },
  {
    id: "inspector",
    target: "[data-tour='inspector']",
    title: "Inspector",
    description:
      "Select a clip to see its settings: position, effects, color, animation and motion graphics. ⌘K searches the sections.",
    position: "left",
    onEnter: () => useUIStore.getState().focusInspector(),
  },
  {
    id: "complete",
    target: null,
    title: "You're ready",
    description:
      "Press ? for keyboard shortcuts. The help button (bottom right) has more walkthroughs, like Animation & Effects and Motion graphics, and the AI Director can do any of this for you.",
    position: "center",
  },
];

export const ONBOARDING_KEY = "openreel-onboarding-complete-v3";
