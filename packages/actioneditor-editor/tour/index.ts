export {
  createTour,
  matchesRoute,
  isAnyTourActive,
} from "./createTour";
export type { TourStep, TourConfig, TourTheme, TourHookReturn } from "./createTour";
export {
  clickAnchor,
  drawerMissing,
  ensurePipelineOpen,
  ensureToolbarPanelOpen,
  closeToolbarPanels,
  ensureApiKeysOpen,
} from "./tour-prelude";

export { GenericTour } from "./GenericTour";
export { TourPopover } from "./TourPopover";

export { registerTour, getRegisteredTours, getTourById } from "./TourRegistry";
export type { RegisteredTour } from "./TourRegistry";

export { TourHub } from "./TourHub";

export {
  buildSearchIndex,
  searchItems,
  registerFeatures,
  getRegisteredFeatures,
} from "./SearchableRegistry";
export type { SearchableItem, FeatureEntry } from "./SearchableRegistry";
