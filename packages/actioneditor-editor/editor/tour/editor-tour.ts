import { createTour, registerTour } from "../../tour";
import { TOUR_STEPS, ONBOARDING_KEY } from "./tour-steps";

export const editorTour = createTour({
  id: "editor",
  label: "Learn the Editor",
  steps: TOUR_STEPS,
  storageKey: ONBOARDING_KEY,
  // First-run onboarding is now driven by the "Welcome to the App" tour, which
  // hands off to this editor tour on completion. Keeping this false prevents two
  // tours from auto-starting at once on the editor route.
  autoStart: false,
  // A guest skips the Welcome tour (it is about the account), so this one is
  // their first-visit tour.
  guestAutoStart: true,
  autoStartDelay: 1200,
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(editorTour);

export const {
  useTour: useEditorTour,
  startTour: startEditorTour,
  stopTour: stopEditorTour,
  resetTour: resetEditorTour,
} = editorTour;
