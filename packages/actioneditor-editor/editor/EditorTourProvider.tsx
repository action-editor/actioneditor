"use client";

import { GenericTour, TourHub } from "../tour";
import { welcomeTour } from "../tour/tour-hub-steps/welcome-steps";
import { AccountHub } from "./AccountHub";
import { OnboardingDialog } from "./OnboardingDialog";
import { VoiceModelsOffer } from "./VoiceModelsOffer";
import { editorTour } from "./tour/editor-tour";
import { mographTour } from "./tour/mograph-tour";
import { motionGraphicsTour } from "./tour/motion-graphics-tour";
import { editorExportTour } from "../tour/tour-hub-steps/editor-export-steps";
import { editorDeepDiveTour } from "../tour/tour-hub-steps/editor-deep-dive-steps";
import { bulkGenerateTour } from "../tour/tour-hub-steps/bulk-generate-steps";
import { aiModelsTour } from "../tour/tour-hub-steps/ai-models-steps";
import { apiKeysTour } from "../tour/tour-hub-steps/api-keys-steps";
import { devicesTour } from "../tour/tour-hub-steps/devices-steps";
import { autoClipTour } from "../tour/tour-hub-steps/auto-clip-steps";
import { reviewTour } from "../tour/tour-hub-steps/review-steps";
import { pipelineTour } from "../tour/tour-hub-steps/pipeline-steps";
import { integrationsTour } from "../tour/tour-hub-steps/integrations-steps";
import { generateImageTour } from "../tour/tour-hub-steps/generate-image-steps";
import { generateVideoTour } from "../tour/tour-hub-steps/generate-video-steps";
import { voicesTour } from "../tour/tour-hub-steps/voices-steps";
import { tracksTour } from "../tour/tour-hub-steps/tracks-steps";
import { avatarsTour } from "../tour/tour-hub-steps/avatars-steps";
import { objectsTour } from "../tour/tour-hub-steps/objects-steps";
import { setsTour } from "../tour/tour-hub-steps/sets-steps";
import { presenterTour } from "../tour/tour-hub-steps/presenter-steps";
import { captionsTour } from "../tour/tour-hub-steps/captions-steps";
import { templatesTour } from "../tour/tour-hub-steps/templates-steps";
import { mergeFieldsTour } from "../tour/tour-hub-steps/merge-fields-steps";
import { recordTour } from "../tour/tour-hub-steps/record-steps";
import { productLabTour } from "../tour/tour-hub-steps/product-lab-steps";
import { websiteSourcesTour } from "../tour/tour-hub-steps/website-sources-steps";
import { lessonTour } from "../training/lesson-tour";

/**
 * Mounts every editor-route tour (app + GHL).
 * Page-only tours stay on ExperienceTourProvider / connect / ext settings.
 */
export function EditorTourProvider() {
  return (
    <>
      <GenericTour useTour={welcomeTour.useTour} theme={welcomeTour.config.theme} />
      <GenericTour useTour={editorTour.useTour} theme={editorTour.config.theme} />
      <GenericTour useTour={mographTour.useTour} theme={mographTour.config.theme} />
      <GenericTour useTour={motionGraphicsTour.useTour} theme={motionGraphicsTour.config.theme} />
      <GenericTour useTour={editorExportTour.useTour} theme={editorExportTour.config.theme} />
      <GenericTour useTour={editorDeepDiveTour.useTour} theme={editorDeepDiveTour.config.theme} />
      <GenericTour useTour={bulkGenerateTour.useTour} theme={bulkGenerateTour.config.theme} />
      <GenericTour useTour={aiModelsTour.useTour} theme={aiModelsTour.config.theme} />
      <GenericTour useTour={apiKeysTour.useTour} theme={apiKeysTour.config.theme} />
      <GenericTour useTour={devicesTour.useTour} theme={devicesTour.config.theme} />
      <GenericTour useTour={autoClipTour.useTour} theme={autoClipTour.config.theme} />
      <GenericTour useTour={reviewTour.useTour} theme={reviewTour.config.theme} />
      <GenericTour useTour={pipelineTour.useTour} theme={pipelineTour.config.theme} />
      <GenericTour useTour={integrationsTour.useTour} theme={integrationsTour.config.theme} />
      <GenericTour useTour={generateImageTour.useTour} theme={generateImageTour.config.theme} />
      <GenericTour useTour={generateVideoTour.useTour} theme={generateVideoTour.config.theme} />
      <GenericTour useTour={voicesTour.useTour} theme={voicesTour.config.theme} />
      <GenericTour useTour={tracksTour.useTour} theme={tracksTour.config.theme} />
      <GenericTour useTour={avatarsTour.useTour} theme={avatarsTour.config.theme} />
      <GenericTour useTour={objectsTour.useTour} theme={objectsTour.config.theme} />
      <GenericTour useTour={setsTour.useTour} theme={setsTour.config.theme} />
      <GenericTour useTour={presenterTour.useTour} theme={presenterTour.config.theme} />
      <GenericTour useTour={captionsTour.useTour} theme={captionsTour.config.theme} />
      <GenericTour useTour={templatesTour.useTour} theme={templatesTour.config.theme} />
      <GenericTour useTour={mergeFieldsTour.useTour} theme={mergeFieldsTour.config.theme} />
      <GenericTour useTour={recordTour.useTour} theme={recordTour.config.theme} />
      <GenericTour useTour={productLabTour.useTour} theme={productLabTour.config.theme} />
      <GenericTour useTour={websiteSourcesTour.useTour} theme={websiteSourcesTour.config.theme} />
      {/* A site owner's tour lesson (Training), refilled each time one starts. */}
      <GenericTour useTour={lessonTour.useTour} theme={lessonTour.config.theme} />
      <TourHub />
      <AccountHub />
      <OnboardingDialog />
      <VoiceModelsOffer />
    </>
  );
}
