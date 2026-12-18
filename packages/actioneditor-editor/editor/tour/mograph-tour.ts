import { createTour, registerTour } from "../../tour";
import { MOGRAPH_TOUR_STEPS, MOGRAPH_TOUR_KEY } from "./mograph-tour-steps";

export const mographTour = createTour({
  id: "mograph",
  label: "Animation & Effects",
  steps: MOGRAPH_TOUR_STEPS,
  storageKey: MOGRAPH_TOUR_KEY,
  theme: { accent: "purple-500", gradient: "from-purple-9 to-pink-9" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(mographTour);

export const {
  useTour: useMoGraphTour,
  startTour: startMoGraphTour,
  stopTour: stopMoGraphTour,
  resetTour: resetMoGraphTour,
} = mographTour;
