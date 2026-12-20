import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import React, { useLayoutEffect, useMemo, useRef } from "react";
import type { PopoverPlacement } from "./popover-placement";
import { motion } from "motion/react";
import { ChevronLeft, ChevronRight, X, RefreshCw } from "lucide-react";
import { useTranslations } from "use-intl";
import type { TourStep, TourTheme } from "./createTour";

interface TourPopoverProps {
  /** Looks the step's words up under `tours.<tourId>.steps.<step id>`; the step's English is the fallback. */
  tourId?: string;
  step: TourStep;
  /** Where the card goes; null puts it in the middle of the screen. */
  placement: PopoverPlacement | null;
  /** The size the card needs, measured: the placement is worked out from it. */
  onCardSize: (size: { width: number; height: number }) => void;
  currentStep: number;
  /** The step indexes the counter and the dots count. */
  countedSteps: number[];
  isFirstStep: boolean;
  isLastStep: boolean;
  waitForMet: boolean;
  theme?: TourTheme;
  onNext: () => void;
  onPrev: () => void;
  onSkip: () => void;
  onGoToStep: (index: number) => void;
  onLoop?: () => void;
}

const POPOVER_WIDTH = 340;
/** 340 px, or the screen less a margin on a phone. */
// Grows with the Text size setting (--text-scale on <html>), like the text inside it.
const CARD_WIDTH = `min(calc(${POPOVER_WIDTH}px * var(--text-scale, 1)), calc(100vw - 24px))`;
const ARROW_SIZE = 8;

const ACCENT_MAP: Record<string, { bg: string; hoverBg: string; text: string; dot: string; border: string; tipBg: string }> = {
  "green-500": { bg: "bg-green-9", hoverBg: "hover:bg-green-9/80", text: "text-green-11", dot: "bg-green-9", border: "border-green-8/30", tipBg: "bg-green-9/10" },
  "purple-500": { bg: "bg-purple-9", hoverBg: "hover:bg-purple-9/80", text: "text-purple-11", dot: "bg-purple-9", border: "border-purple-8/30", tipBg: "bg-purple-9/10" },
  "blue-500": { bg: "bg-accent-9", hoverBg: "hover:bg-accent-9/80", text: "text-accent-11", dot: "bg-accent-9", border: "border-accent-8/30", tipBg: "bg-accent-9/10" },
  "violet-500": { bg: "bg-violet-9", hoverBg: "hover:bg-violet-9/80", text: "text-violet-11", dot: "bg-violet-9", border: "border-violet-8/30", tipBg: "bg-violet-9/10" },
  primary: { bg: "bg-primary", hoverBg: "hover:bg-primary/80", text: "text-primary", dot: "bg-primary", border: "border-primary/30", tipBg: "bg-primary/10" },
};

function accentClasses(accent: string) {
  return ACCENT_MAP[accent] || ACCENT_MAP.primary;
}

export const TourPopover: React.FC<TourPopoverProps> = ({
  tourId,
  step: sourceStep,
  placement,
  onCardSize,
  currentStep,
  countedSteps,
  isFirstStep,
  isLastStep,
  waitForMet,
  theme,
  onNext,
  onPrev,
  onSkip,
  onGoToStep,
  onLoop,
}) => {
  const t = useTranslations("tourPopover");
  const tTours = useTranslations("tours");
  const step = useMemo(() => {
    if (!tourId) return sourceStep;
    const base = `${tourId}.steps.${sourceStep.id}`;
    const word = (key: string, english: string | undefined) =>
      english !== undefined && tTours.has(`${base}.${key}` as never) ? tTours(`${base}.${key}` as never) : english;
    // The Claude artifact has its own words for a step whose subject is partly hidden there.
    const alt = isClaudeArtifact() ? sourceStep.artifact : undefined;
    const tips = alt?.tips ? alt.tips.map((tip, i) => word(`artifact.tips.${i}`, tip) ?? tip) : sourceStep.tips?.map((tip, i) => word(`tips.${i}`, tip) ?? tip);
    return {
      ...sourceStep,
      title: (alt?.title ? word("artifact.title", alt.title) : word("title", sourceStep.title)) ?? sourceStep.title,
      description: (alt?.description ? word("artifact.description", alt.description) : word("description", sourceStep.description)) ?? sourceStep.description,
      tips,
      actionLabel: word("actionLabel", sourceStep.actionLabel),
      loopLabel: word("loopLabel", sourceStep.loopLabel),
      exitLabel: word("exitLabel", sourceStep.exitLabel),
    };
  }, [tourId, sourceStep, tTours]);
  const accent = theme?.accent || "primary";
  const gradient = theme?.gradient;
  const colors = accentClasses(accent);

  // The card's real size (offset sizes ignore the entry scale animation), so
  // the side it goes on is chosen from what it needs, not a guess.
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    // A new step starts at the top of its text.
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    const update = () => {
      const width = el.offsetWidth;
      // The height its text needs, also while the card is held shorter than that.
      const body = bodyRef.current;
      const height = el.offsetHeight + (body ? body.scrollHeight - body.clientHeight : 0);
      onCardSize({ width, height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [currentStep, onCardSize]);

  const computedPosition = placement ?? { x: 0, y: 0 };
  const arrowPosition = placement?.arrow ?? null;
  const arrowOffset = placement?.arrowOffset ?? 0;

  const isCentered = !placement;
  const hasLoop = !!step.loopTo && onLoop;
  const nextDisabled = step.nextDisabled && !waitForMet;
  const nextLabel = step.actionLabel || (isLastStep ? t("getStarted") : t("next"));

  return (
    <motion.div
      data-tour-card=""
      drag={!isCentered}
      dragMomentum={false}
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.95 }}
      transition={{ type: "spring", stiffness: 500, damping: 30 }}
      className={`fixed z-[calc(var(--layer-tour)+2)] ${isCentered ? "inset-0 flex items-center justify-center pointer-events-none" : ""}`}
      style={
        isCentered
          ? undefined
          : { left: computedPosition.x, top: computedPosition.y, width: CARD_WIDTH }
      }
    >
        {arrowPosition && !isCentered && (
          <div
            className="absolute w-0 h-0 z-10 pointer-events-none"
            style={{
              ...(arrowPosition === "left" && {
                left: -ARROW_SIZE,
                top: arrowOffset,
                transform: "translateY(-50%)",
                borderTop: `${ARROW_SIZE}px solid transparent`,
                borderBottom: `${ARROW_SIZE}px solid transparent`,
                borderRight: `${ARROW_SIZE}px solid var(--border)`,
              }),
              ...(arrowPosition === "right" && {
                right: -ARROW_SIZE,
                top: arrowOffset,
                transform: "translateY(-50%)",
                borderTop: `${ARROW_SIZE}px solid transparent`,
                borderBottom: `${ARROW_SIZE}px solid transparent`,
                borderLeft: `${ARROW_SIZE}px solid var(--border)`,
              }),
              ...(arrowPosition === "top" && {
                top: -ARROW_SIZE,
                left: arrowOffset,
                transform: "translateX(-50%)",
                borderLeft: `${ARROW_SIZE}px solid transparent`,
                borderRight: `${ARROW_SIZE}px solid transparent`,
                borderBottom: `${ARROW_SIZE}px solid var(--border)`,
              }),
              ...(arrowPosition === "bottom" && {
                bottom: -ARROW_SIZE,
                left: arrowOffset,
                transform: "translateX(-50%)",
                borderLeft: `${ARROW_SIZE}px solid transparent`,
                borderRight: `${ARROW_SIZE}px solid transparent`,
                borderTop: `${ARROW_SIZE}px solid var(--border)`,
              }),
            }}
          />
        )}

      <div
        ref={cardRef}
        className={`relative bg-background-secondary border ${gradient ? colors.border : "border-border"} rounded-xl shadow-2xl pointer-events-auto overflow-hidden flex flex-col`}
        style={{ width: isCentered ? CARD_WIDTH : "100%", maxHeight: (!isCentered && placement?.maxHeight) || "calc(100vh - 32px)" }}
      >
        {gradient && (
          <div className={`bg-gradient-to-r ${gradient} px-4 py-3 flex items-center justify-between`}>
            <div>
              <h3 className="text-gray-12 font-semibold text-2">{step.title}</h3>
              <p className="text-gray-11 text-10px">
                {t("stepOf", { current: Math.max(countedSteps.indexOf(currentStep), 0) + 1, total: countedSteps.length })}
              </p>
            </div>
            <button
              onClick={onSkip}
              aria-label={t("close")}
              className="p-1 rounded hover:bg-gray-a3 text-gray-11 hover:text-gray-12 transition-colors"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {!gradient && (
          <button
            onClick={onSkip}
            aria-label={t("close")}
            className="absolute top-3 right-3 p-1 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors z-10"
          >
            <X size={14} />
          </button>
        )}

        <div ref={bodyRef} className="p-5 overflow-y-auto shrink" style={{ minHeight: 0 }}>
          {!gradient && (
            <motion.h2
              key={`title-${currentStep}`}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.1 }}
              className="text-4 font-bold text-text-primary mb-2 pr-6"
            >
              {step.title}
            </motion.h2>
          )}

          <motion.p
            key={`desc-${currentStep}`}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.15 }}
            className="text-2 text-text-secondary mb-4 leading-relaxed"
          >
            {step.description}
          </motion.p>

          {step.tips && step.tips.length > 0 && (
            <motion.div
              key={`tips-${currentStep}`}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2 }}
              className={`${colors.tipBg} rounded-lg p-3 mb-4`}
            >
              <ul className="space-y-1.5">
                {step.tips.map((tip, index) => (
                  <li key={index} className="flex items-start gap-2 text-1 text-text-secondary">
                    <span className={`${colors.text} mt-0.5`}>•</span>
                    {tip}
                  </li>
                ))}
              </ul>
            </motion.div>
          )}

          <div className="flex items-center justify-center gap-1.5 mb-4">
            {countedSteps.map((index, n) => (
              <button
                key={index}
                type="button"
                aria-label={t("stepOf", { current: n + 1, total: countedSteps.length })}
                aria-current={index === currentStep ? "step" : undefined}
                onClick={() => onGoToStep(index)}
                className={`h-1.5 rounded-full transition-all ${
                  index === currentStep
                    ? `w-5 ${colors.dot}`
                    : `w-1.5 bg-border hover:${colors.dot}/50`
                }`}
              />
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between px-4 py-3 border-t border-border bg-background-tertiary rounded-b-xl shrink-0">
          <button
            onClick={onPrev}
            disabled={isFirstStep}
            className="flex items-center gap-1 px-3 py-1.5 text-1 text-text-secondary hover:text-text-primary disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronLeft size={14} />
            {t("back")}
          </button>

          <button
            onClick={onSkip}
            className="px-3 py-1.5 text-1 text-text-muted hover:text-text-secondary transition-colors"
          >
            {hasLoop ? (step.exitLabel || t("done")) : t("skip")}
          </button>

          {hasLoop ? (
            <button
              onClick={onLoop}
              className={`flex items-center gap-1 px-4 py-1.5 ${gradient ? `bg-gradient-to-r ${gradient}` : colors.bg} text-white rounded-lg text-1 font-medium ${colors.hoverBg} transition-colors`}
            >
              <RefreshCw size={12} />
              {step.loopLabel || t("doAnother")}
            </button>
          ) : (
            <button
              onClick={onNext}
              disabled={!!nextDisabled}
              className={`flex items-center gap-1 px-4 py-1.5 ${gradient ? `bg-gradient-to-r ${gradient}` : colors.bg} text-white rounded-lg text-1 font-medium ${colors.hoverBg} disabled:opacity-50 disabled:cursor-not-allowed transition-colors`}
            >
              {nextLabel}
              {!isLastStep && !step.actionLabel && <ChevronRight size={14} />}
            </button>
          )}
        </div>
      </div>
    </motion.div>
  );
};
