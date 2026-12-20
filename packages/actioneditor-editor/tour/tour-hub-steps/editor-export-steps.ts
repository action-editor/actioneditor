import { createTour, registerTour, type TourStep } from "../index";
import { closeExportWindow, openExportWindow } from "../tour-prelude";

const EXPORT_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Save vs Export",
    description:
      "Save and Export are easy to confuse. Save persists the template. Export renders a file (and can upload it). Let's walk through both.",
    position: "center",
  },
  {
    id: "save",
    target: "[data-tour='save-template']",
    title: "Save",
    description:
      "Toolbar Save writes this template back to your account (or HighLevel). It does not render a video file. Use it often while you edit.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='save-template']"),
  },
  {
    id: "preview",
    target: "[data-tour='preview']",
    title: "Preview Before Exporting",
    description:
      "Always preview your project before exporting. Play through the timeline to check cuts, transitions, and audio levels.",
    position: "bottom",
  },
  {
    id: "timeline-check",
    target: "[data-tour='timeline']",
    title: "Check Your Timeline",
    description:
      "Make sure all clips are trimmed, transitions are in place, and audio levels look right. The entire timeline duration will be exported.",
    position: "top",
  },
  {
    id: "export-button",
    target: "[data-tour='export-section']",
    title: "The Export Button",
    description:
      "EXPORT opens one shortcut and three kinds. MP4 Standard is one click at the project size. Video…, Audio… and Image… each open the export window on their own tab.",
    tips: [
      "MP4 (H.264) is the right answer for most posts",
      "Image… covers both a still frame (PNG/JPEG/WebP) and an animated GIF",
      "Under Upload to, pick where the file goes, such as My Files or HighLevel",
    ],
    position: "left",
    onEnter: closeExportWindow,
  },
  {
    id: "export-size",
    target: "[data-tour='export-size']",
    title: "Format, Then Size",
    description:
      "Inside the window you pick the file format, then the size — either a quality tier (480p through 4K) or your own dimensions. Type ONE number, say 1000 wide, and the other side follows your project's shape automatically.",
    tips: [
      "A still can be any pixel size; video and GIF round to even numbers because encoders require it",
      "Stills fill their time from the playhead — scrub to the frame you want first",
      "GIF is capped at 15 seconds; it has no inter-frame compression, so a longer loop is a file nobody can post",
    ],
    position: "left",
    fallbackTarget: "[data-tour='export-dialog']",
    onEnter: openExportWindow,
  },
  {
    id: "export-sources",
    artifactSkip: true,
    target: "[data-tour='export-sources']",
    title: "Sharpen the Footage First",
    description:
      "Exporting at 4K does not make 720p clips 4K. When the window finds footage smaller than your export size it lists it, and the switch upscales each source ONCE before encoding: on this computer, your Hugging Face or one of our GPU machines.",
    tips: [
      "It is per source, not per export — later caption or text edits reuse the sharp copies",
      "A long upload cut down to a short clip only upscales the part the timeline uses; the original stays in your library",
      "No GPU box available? The window says so and you can export anyway with the softer built-in upscale",
    ],
    position: "left",
    fallbackTarget: "[data-tour='export-dialog']",
    onEnter: openExportWindow,
  },
  {
    id: "complete",
    artifact: { description: "Save to keep the template. EXPORT to render a video, an audio mix, a still frame, or a GIF, and save it to this computer." },
    target: null,
    title: "Ready to Export!",
    description:
      "Save to keep the template. EXPORT to render a video, an audio mix, a still frame, or a GIF, and send it to the storage you picked.",
    position: "center",
    onEnter: closeExportWindow,
  },
];

export const editorExportTour = createTour({
  id: "editor-export",
  label: "Exporting Your Project",
  steps: EXPORT_STEPS,
  // Bumped: the flat MP4/4K/1080p/WAV ladder the v2 tour described is gone, so
  // anyone who finished that one should be shown the kind → format → size flow.
  onEnd: closeExportWindow,
  storageKey: "editor-export-tour-complete-v3",
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(editorExportTour);
