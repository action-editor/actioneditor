import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import { TourPopover } from "./TourPopover";
import { placePopover } from "./popover-placement";
import type { TourHookReturn, TourTheme } from "./createTour";

interface GenericTourProps {
  useTour: () => TourHookReturn;
  theme?: TourTheme;
}

export const GenericTour: React.FC<GenericTourProps> = ({ useTour, theme }) => {
  const {
    tourId,
    isActive,
    currentStep,
    step,
    targetRect: wholeTarget,
    isFirstStep,
    isLastStep,
    countedSteps,
    waitForMet,
    next,
    prev,
    skip,
    goToStep,
    loop,
  } = useTour();

  const overlayRef = useRef<HTMLDivElement>(null);

  const [cardSize, setCardSize] = useState({ width: 340, height: 280 });
  const onCardSize = useCallback((size: { width: number; height: number }) => {
    setCardSize((prev) =>
      Math.abs(prev.width - size.width) < 1 && Math.abs(prev.height - size.height) < 1 ? prev : size,
    );
  }, []);
  const position = step?.position;
  const placement = useMemo(() => {
    if (!wholeTarget || !position || position === "center") return null;
    return placePopover(wholeTarget, cardSize, position, { width: window.innerWidth, height: window.innerHeight });
  }, [wholeTarget, position, cardSize]);
  // A card over a screen-filling target takes an edge of it; the highlight keeps the rest.
  const targetRect = placement?.target ?? wholeTarget;

  // When a step points at an element inside a Radix modal (e.g. the Campaigns,
  // Social, or AI Models panels), the popover is portaled to <body> as a
  // sibling of the dialog. Radix would treat clicks/focus on the tour as
  // "interact outside" and close the dialog. Swallow those native events at the
  // overlay root (bubble phase) before they reach Radix's document listeners.
  // The tour's own React onClick handlers still fire on the child elements.
  useEffect(() => {
    if (!isActive) return;
    const node = overlayRef.current;
    if (!node) return;
    const stop = (e: Event) => e.stopPropagation();
    const events = ["pointerdown", "mousedown", "touchstart", "focusin"] as const;
    for (const ev of events) node.addEventListener(ev, stop);
    return () => {
      for (const ev of events) node.removeEventListener(ev, stop);
    };
  }, [isActive]);

  if (!isActive || !step) {
    return null;
  }

  const padding = 12;
  const hasTarget = !!targetRect;
  const isInteractive = !!step.interactive;

  const spotlightRect = hasTarget
    ? {
        left: targetRect.left - padding,
        top: targetRect.top - padding,
        width: targetRect.width + padding * 2,
        height: targetRect.height + padding * 2,
      }
    : null;

  const BORDER_MAP: Record<string, string> = {
    "green-500": "border-green-8",
    "purple-500": "border-purple-8",
    "blue-500": "border-accent-8",
    "violet-500": "border-violet-8",
    primary: "border-primary",
  };
  const borderClass = BORDER_MAP[theme?.accent || "primary"] || "border-primary";

  const overlay = (
    <AnimatePresence mode="wait">
      <div
        key="tour-overlay"
        ref={overlayRef}
        className="openreel-editor fixed inset-0 z-(--layer-tour) pointer-events-none"
      >
        {hasTarget && spotlightRect ? (
          <>
            <motion.div
              key={`top-${currentStep}`}
              className="fixed left-0 right-0 top-0 bg-black/80 pointer-events-auto"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1, height: spotlightRect.top }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              onClick={skip}
            />
            <motion.div
              key={`bottom-${currentStep}`}
              className="fixed left-0 right-0 bottom-0 bg-black/80 pointer-events-auto"
              initial={{ opacity: 0 }}
              animate={{
                opacity: 1,
                top: spotlightRect.top + spotlightRect.height,
              }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              onClick={skip}
            />
            <motion.div
              key={`left-${currentStep}`}
              className="fixed left-0 bg-black/80 pointer-events-auto"
              initial={{ opacity: 0 }}
              animate={{
                opacity: 1,
                top: spotlightRect.top,
                width: spotlightRect.left,
                height: spotlightRect.height,
              }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              onClick={skip}
            />
            <motion.div
              key={`right-${currentStep}`}
              className="fixed right-0 bg-black/80 pointer-events-auto"
              initial={{ opacity: 0 }}
              animate={{
                opacity: 1,
                top: spotlightRect.top,
                left: spotlightRect.left + spotlightRect.width,
                height: spotlightRect.height,
              }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              onClick={skip}
            />
            {/* Spotlight cutout — click-through when interactive */}
            <motion.div
              key={`ring-${currentStep}`}
              className={`fixed ${isInteractive ? "pointer-events-none" : "pointer-events-auto"} border-2 ${borderClass} rounded-lg`}
              initial={{ opacity: 0, scale: 1.05 }}
              animate={{
                opacity: 1,
                scale: 1,
                left: spotlightRect.left,
                top: spotlightRect.top,
                width: spotlightRect.width,
                height: spotlightRect.height,
              }}
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              style={{
                boxShadow: "0 0 0 4px color-mix(in srgb, var(--brand) 20%, transparent), 0 0 20px color-mix(in srgb, var(--brand) 30%, transparent)",
              }}
            />
          </>
        ) : (
          <motion.div
            key="full-overlay"
            className="fixed inset-0 bg-black/80 pointer-events-auto"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
            onClick={skip}
          />
        )}

        <TourPopover
          tourId={tourId}
          step={step}
          placement={placement}
          onCardSize={onCardSize}
          currentStep={currentStep}
          countedSteps={countedSteps}
          isFirstStep={isFirstStep}
          isLastStep={isLastStep}
          waitForMet={waitForMet}
          theme={theme}
          onNext={next}
          onPrev={prev}
          onSkip={skip}
          onGoToStep={goToStep}
          onLoop={step.loopTo ? loop : undefined}
        />
      </div>
    </AnimatePresence>
  );

  // Portal to <body> so the overlay shares the root stacking context. Without
  // this, a Radix Dialog (also portaled to <body>) renders above the tour,
  // because the tour's layer is trapped inside the editor's stacking context.
  // --layer-tour is above dialogs and menus (app/theme/tokens.css).
  // Panel-based tours (Campaigns, Social, AI Models, etc.) target elements
  // inside those dialogs, so the popover must sit on top of them.
  if (typeof document === "undefined") return null;
  return createPortal(overlay, document.body);
};
