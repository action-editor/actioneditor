import { createTour, registerTour, type TourStep } from "../index";
import { openInspectorSection } from "../../editor/inspector/open-section";
import { useUIStore } from "../../stores/ui-store";
import { ensureClipSelected } from "../tour-prelude";

const DEEP_DIVE_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Editor Deep Dive",
    description:
      "Ready to go beyond the basics? This tour covers the audio mixer, settings, the Inspector's sections, and the timeline's right-click menus.",
    position: "center",
  },
  {
    id: "audio-mixer",
    target: "[data-tour='audio-mixer-btn']",
    title: "Audio Mixer",
    description:
      "Click the music note (or More / hamburger on compact layouts) to open the Audio Mixer. Control per-track volume, pan, and master output.",
    position: "bottom",
    fallbackTarget: "[data-tour='toolbar-more'], [data-tour='toolbar-menu']",
  },
  {
    id: "settings",
    artifact: { description: "The gear (or More / hamburger on compact layouts) opens your preferences: language, auto-save, canvas size, preset packs and plugins." },
    target: "[data-tour='settings-btn']",
    title: "Settings",
    description:
      "The gear (or More / hamburger on compact layouts) opens your preferences, storage, connections, AI models, and your own keys for other services. MCP / personal keys are a separate toolbar button — see the API Keys walkthrough.",
    position: "bottom",
    fallbackTarget: "[data-tour='toolbar-more'], [data-tour='toolbar-menu']",
  },
  {
    id: "inspector-always",
    artifact: { description: "Media Library and Record stay available with no clip selected. They are how you get footage onto the timeline." },
    target: "[data-tour='inspector']",
    title: "Always-On Inspector",
    description:
      "Media Library, Record, and Cloud Sources stay available with no clip selected. They are how you get footage onto the timeline.",
    position: "left",
    onEnter: () => {
      useUIStore.getState().clearSelection();
      openInspectorSection("media-library");
    },
  },
  {
    id: "inspector-clip",
    target: "[data-tour='inspector']",
    title: "Clip-Gated Inspector",
    description:
      "With a clip selected, the Inspector adds its sections: Color Grading, Motion Tracking, Speed, Green Screen, Background Removal, 3D Transforms, and more, depending on the kind of clip.",
    tips: [
      "Color Grading — curves, wheels, LUTs, HSL",
      "Motion Tracking — pin elements to moving subjects",
      "Speed Ramping — dynamic slow-mo",
    ],
    position: "left",
    onEnter: () => ensureClipSelected(),
  },
  {
    id: "timeline-advanced",
    target: "[data-tour='timeline']",
    title: "Delete and Ripple Delete",
    description:
      "Delete removes a clip and later clips keep their times. Ripple Delete (Shift+Delete) pulls later clips on that track left; other tracks stay put, so captions or B-roll can fall out of sync. Right-click a clip for both, plus Split and Duplicate.",
    tips: [
      "Use markers to annotate important points",
    ],
    position: "top",
  },
  {
    id: "complete",
    target: null,
    title: "You're a Pro!",
    description:
      "You've explored the advanced features. Experiment with AI tools, tweak audio in the mixer, and use keyframe animation to bring your projects to life.",
    position: "center",
  },
];

export const editorDeepDiveTour = createTour({
  id: "editor-deep-dive",
  label: "Editor Deep Dive",
  steps: DEEP_DIVE_STEPS,
  storageKey: "editor-deep-dive-tour-complete-v2",
  theme: { accent: "violet-500", gradient: "from-violet-9 to-purple-9" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(editorDeepDiveTour);
