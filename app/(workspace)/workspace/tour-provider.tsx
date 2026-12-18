"use client";

import { AccountHub } from "../../../packages/actioneditor-editor/editor/AccountHub";
import { GenericTour, TourHub } from "../../../packages/actioneditor-editor/tour";
import { uploadsTour } from "../../../packages/actioneditor-editor/tour/tour-hub-steps/uploads-projects-steps";

/** Page-only tours. Editor-route tours mount from EditorTourProvider. */
export function ExperienceTourProvider() {
  return (
    <>
      <GenericTour useTour={uploadsTour.useTour} theme={uploadsTour.config.theme} />
      <TourHub />
      <AccountHub />
    </>
  );
}
