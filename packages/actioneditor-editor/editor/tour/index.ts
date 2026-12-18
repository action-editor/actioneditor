// Re-export generic tour system
export { GenericTour, TourHub } from "../../tour";
export type { TourStep, TourConfig, TourTheme, TourHookReturn } from "../../tour";

// Editor tour
export {
  editorTour,
  useEditorTour,
  startEditorTour,
  stopEditorTour,
  resetEditorTour,
} from "./editor-tour";

// Backward-compatible aliases
export {
  startEditorTour as startTour,
  stopEditorTour as stopTour,
  useEditorTour as useTour,
} from "./editor-tour";

// MoGraph tour
export {
  mographTour,
  useMoGraphTour,
  startMoGraphTour,
  stopMoGraphTour,
  resetMoGraphTour,
} from "./mograph-tour";

// Step data (still used by the tour configs)
export { TOUR_STEPS, ONBOARDING_KEY } from "./tour-steps";
export { MOGRAPH_TOUR_STEPS, MOGRAPH_TOUR_KEY } from "./mograph-tour-steps";
export type { MoGraphTourStep } from "./mograph-tour-steps";

// Legacy component names — now use GenericTour instead
export { GenericTour as SpotlightTour } from "../../tour";
export { GenericTour as MoGraphTour } from "../../tour";
