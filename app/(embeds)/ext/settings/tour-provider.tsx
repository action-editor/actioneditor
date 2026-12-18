"use client";

import { GenericTour, TourHub } from "../../../../packages/actioneditor-editor/tour";
import { ghlSettingsTour } from "../../../../packages/actioneditor-editor/tour/tour-hub-steps/ghl-settings-steps";
import { BrowserAiBoot } from "../../../../packages/actioneditor-editor/components/browser-ai/BrowserAiBoot";

export function GhlSettingsTourProvider() {
  return (
    <>
      <GenericTour useTour={ghlSettingsTour.useTour} theme={ghlSettingsTour.config.theme} />
      <TourHub />
      <BrowserAiBoot />
    </>
  );
}
