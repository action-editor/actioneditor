import type { TourStep } from "../../tour";
import { ensureClipSelected } from "../../tour/tour-prelude";
import { openInspectorSection } from "../inspector/open-section";

export interface MoGraphTourStep extends TourStep {
  action?: "highlight" | "demo";
}

/** Select a clip, then open the Inspector section the step explains. */
const showSection = (sectionId: string, prefer: "any" | "text" = "any") => () => {
  ensureClipSelected(prefer);
  openInspectorSection(sectionId);
};

export const MOGRAPH_TOUR_STEPS: MoGraphTourStep[] = [
  {
    id: "intro",
    target: null,
    title: "Motion Graphics & Animation",
    description:
      "Learn how to create professional animations with keyframes, motion paths, and particle effects. These Inspector sections show for a selected clip, so we'll select one on your timeline if you haven't.",
    position: "center",
  },
  {
    id: "keyframes-inspector",
    target: "[data-section-id='keyframes']",
    title: "Keyframe Animation",
    description:
      "Expand the Keyframes section in the Inspector. The plus (\"Add Keyframe at …\") adds a keyframe at the playhead.",
    tips: [
      "Each property can have its own animation curve",
      "Choose from 30+ easing presets for smooth motion",
      "Easing is edited in the Inspector or Keyframe Editor, not on the timeline curve",
    ],
    position: "left",
    onEnter: showSection("keyframes"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "keyframes-timeline",
    target: "[data-tour='timeline']",
    title: "Timeline Keyframe View",
    description:
      "Click the expand arrow on any track header to reveal keyframe sub-tracks. Drag keyframe diamonds to adjust timing visually. The curve between them is display-only.",
    tips: [
      "Diamond markers show keyframe positions",
      "Drag horizontally to change timing",
    ],
    position: "top",
  },
  {
    id: "keyframe-editor",
    target: "[data-tour='keyframe-editor-btn']",
    title: "Keyframe Editor",
    description:
      "Open the Keyframe Editor from the toolbar diamond (or More / hamburger on compact layouts) for precise control. Edit value curves, copy/paste keyframes, and fine-tune animations.",
    tips: [
      "Drag keyframe points to adjust time and value",
      "Select multiple keyframes with Shift+click",
      "Apply easing presets to selected keyframes",
    ],
    position: "bottom",
    fallbackTarget: "[data-tour='toolbar-more'], [data-tour='toolbar-menu']",
  },
  {
    id: "motion-path",
    target: "[data-section-id='motion-path']",
    title: "Motion Paths",
    description:
      "Turn on Motion Path, then click Edit Path on Canvas and draw a path on the preview; the clip follows it as it animates.",
    tips: [
      "Click on the canvas to add path points",
      "Drag control handles to curve the path",
      "Great for flying logos and dynamic text",
    ],
    position: "left",
    onEnter: showSection("motion-path"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "particle-effects",
    target: "[data-section-id='particle-effects']",
    title: "Particle Effects",
    description:
      "Add cinematic particle effects like confetti, sparkles, dust, and explosions. Find them in the Inspector's Particle Effects section.",
    tips: [
      "Choose from preset effects or customize",
      "Adjust particle count, speed, and colors",
      "Set timing for when effects appear",
    ],
    position: "left",
    onEnter: showSection("particle-effects"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "emphasis-animations",
    target: "[data-section-id='emphasis-animation']",
    title: "Emphasis Animations",
    description:
      "Make elements pop with attention-grabbing animations. Pulse, bounce, shake, wiggle, and more — perfect for highlighting important content.",
    tips: [
      "Over 20 built-in emphasis presets",
      "Set duration and loop count",
      "Combine with entrance/exit animations",
    ],
    position: "left",
    onEnter: showSection("emphasis-animation"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "text-animations",
    target: "[data-section-id='text-animation']",
    title: "Text Animation Presets",
    description:
      "Select a text clip to see this section. Characters can fade in, slide, bounce, or appear with typewriter effects.",
    tips: [
      "Over 15 text animation styles",
      "Per-character or per-word animation",
      "Customize timing and easing",
    ],
    position: "left",
    onEnter: showSection("text-animation", "text"),
    fallbackTarget: "[data-tour='inspector']",
  },
  {
    id: "complete",
    target: null,
    title: "Start Animating!",
    description:
      "You're ready to create professional motion graphics. Select a clip and start experimenting with keyframes and effects. Split is S — there is no K shortcut for keyframes.",
    tips: [
      "Use Plus in the Inspector to add a keyframe at the playhead",
      "Press ? for keyboard shortcuts",
      "Combine effects for unique animations",
    ],
    position: "center",
  },
];

export const MOGRAPH_TOUR_KEY = "openreel-mograph-tour-complete-v2";
