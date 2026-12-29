import { createTour, registerTour, type TourStep } from "../index";
import { ensurePublishPanel, isGuest, noPipelines } from "../tour-prelude";

const REVIEW_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Review & Approve Clips",
    description:
      "Generated clips don't post automatically — you review each one first. Let's walk through the review-to-schedule handoff.",
    position: "center",
  },
  {
    id: "review-rail",
    target: "[data-tour='review-rail']",
    title: "The Review Queue",
    description:
      "The pipeline Publish tab lists clips waiting on you, scoped to the current pipeline. The number beside To review is how many are waiting.",
    tips: [
      "Open Publish from the pipeline drawer to get here",
      "Filter by account or platform",
    ],
    position: "right",
    skipIf: noPipelines,
    onEnter: () => ensurePublishPanel("review"),
    fallbackTarget: "[data-tour='publish-panel-review']",
  },
  {
    id: "open-clip",
    target: null,
    title: "Review in the Canvas",
    description:
      "Click any clip to open it in the canvas. Edit its text, then press Approve or Post now. The X rejects it.",
    tips: [
      "Approve gives it the pipeline's next posting time, if it has posting times",
      "Post now sends it to its accounts at once, after you say yes",
      "Post later is for a time of your own",
    ],
    position: "center",
  },
  {
    id: "schedule-panel",
    artifact: { title: "Download and Post", description: "Approved videos stay in this browser with their title, description and hashtags. Download them and post them yourself, or post them from actioneditor.com." },
    target: "[data-tour='publish-panel-approved']",
    title: "What Happens After Approve",
    description:
      "An approved post takes the next posting time from Publish settings. Without posting times it waits under Publish → Approved until you post it or pick a time. Everything that is coming is under Upcoming in the bottom bar; what went out is under Past posts.",
    position: "right",
    onEnter: () => ensurePublishPanel("review"),
    fallbackTarget: "[data-tour='status-bar']",
    skipIf: isGuest,
  },
  {
    id: "complete",
    target: null,
    title: "Reviewed & Ready",
    description:
      "That's the review loop: pick a clip, polish captions, approve or schedule.",
    position: "center",
  },
];

export const reviewTour = createTour({
  id: "review",
  label: "Review & Approve Clips",
  steps: REVIEW_STEPS,
  storageKey: "review-tour-complete-v2",
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(reviewTour);
