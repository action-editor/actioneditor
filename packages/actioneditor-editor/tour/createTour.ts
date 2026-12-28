import { asRoutePath } from "@/lib/experience/app";
import { guestPanelDismissed } from "@/lib/editor/session";
import { guestLandingOpen } from "@/lib/guest/landing-state";
import { onboardingSettled } from "@/lib/onboarding/state";
import { getEditorHost } from "@/packages/editor-host";
import { useState, useCallback, useEffect, useSyncExternalStore } from "react";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { resolveStep } from "./resolve-step";
import { railSectionForTarget, requestRailSection } from "@/lib/rail/sections";

/** The editor route a guest session is matched as (see matchesRoute). */
const GUEST_AS_EDITOR_ROUTE = "/workspace/media/editor/guest";

/** URL pathname patterns. `*` matches exactly one path segment. Empty = everywhere. */
export function matchesRoute(routes: string[] | undefined, pathname: string): boolean {
  if (!routes || routes.length === 0) return true;
  // Patterns are written against the route (/workspace/…); the address is /app/….
  const paths = [asRoutePath(pathname)];
  // The guest editor lives at /guest, /guest/<id>, actioneditor.com/ and the
  // WordPress host: none of them look like the editor route, so a guest
  // session counts as being on it.
  if (getEditorHost().identity.promptForAccount) paths.push(GUEST_AS_EDITOR_ROUTE);
  return paths.some((routePath) => {
    const pathParts = routePath.split("/");
    return routes.some((pattern) => {
      const patternParts = pattern.split("/");
      if (patternParts.length !== pathParts.length) return false;
      return patternParts.every((p, i) => p === "*" || p === pathParts[i]);
    });
  });
}

/**
 * The element a step points at: the first match that is on the page and has
 * a size. A selector can match a hidden copy first (a desktop button and its
 * phone menu row, a closed tab's panel).
 */
export function findTourTarget(selector: string): Element | null {
  for (const el of document.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return el;
  }
  return null;
}

/**
 * The part of an element that can be seen: its box cut to the panels that
 * scroll or hide it and to the window. Ringing the whole box of a long section
 * lit up whatever lies past its panel's fold (the timeline under the drawer).
 * An element scrolled fully out of sight gives its whole box.
 */
export function visibleTargetRect(el: Element): DOMRect {
  const whole = el.getBoundingClientRect();
  let { left, top, right, bottom } = whole;
  const clips = (overflow: string) => overflow !== "visible";
  for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
    const style = getComputedStyle(p);
    if (p !== el) {
      const box = p.getBoundingClientRect();
      if (clips(style.overflowX)) {
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      if (clips(style.overflowY)) {
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
      }
    }
    // Panels outside a fixed element do not cut it.
    if (style.position === "fixed") break;
  }
  left = Math.max(left, 0);
  top = Math.max(top, 0);
  right = Math.min(right, window.innerWidth);
  bottom = Math.min(bottom, window.innerHeight);
  if (right - left < 4 || bottom - top < 4) return whole;
  return new DOMRect(left, top, right - left, bottom - top);
}

/**
 * Scroll the lists and panels around an element just enough to show it.
 * `scrollIntoView` also scrolls boxes that only hide their overflow: pointing
 * at the Inspector closed off the right edge of a narrow window slid the whole
 * editor sideways, with no scrollbar to bring it back.
 */
export function scrollIntoSight(el: Element): void {
  const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";
  // How far to move so [from, to] fits [start, end]; a longer element keeps its start in sight.
  const shift = (from: number, to: number, start: number, end: number) =>
    from < start ? (to > end ? 0 : from - start) : to > end ? Math.min(to - end, from - start) : 0;
  for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
    const style = getComputedStyle(p);
    if (p !== el) {
      const r = el.getBoundingClientRect();
      const box = p.getBoundingClientRect();
      if (scrolls(style.overflowY)) p.scrollTop += shift(r.top, r.bottom, box.top, box.bottom);
      if (scrolls(style.overflowX)) p.scrollLeft += shift(r.left, r.right, box.left, box.right);
    }
    if (style.position === "fixed") break;
  }
}

/** A step's element: its target, else its fallback (a menu the button folded into, the panel around a missing section). */
function findStepTarget(step: TourStep): Element | null {
  return (
    (step.target ? findTourTarget(step.target) : null) ??
    (step.fallbackTarget ? findTourTarget(step.fallbackTarget) : null)
  );
}

let activeTourCount = 0;
export function isAnyTourActive(): boolean {
  return activeTourCount > 0;
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

export interface TourStep {
  id: string;
  target: string | null;
  /** Pointed at while `target` is not on the page. */
  fallbackTarget?: string;
  title: string;
  description: string;
  tips?: string[];
  position: "center" | "top" | "bottom" | "left" | "right";

  interactive?: boolean;
  waitFor?: string;
  waitForRemoval?: string;
  /** Goes to the next step by itself when this appears: the person used the highlighted control instead of Next. */
  advanceOn?: string;
  actionLabel?: string;
  nextDisabled?: boolean;
  /** Read before `onEnter`, so never skip on something `onEnter` opens. */
  skipIf?: () => boolean;
  /** Left out in the Claude artifact: what it shows is hidden there or needs the internet. */
  artifactSkip?: boolean;
  /** The words shown instead in the Claude artifact, where part of what the step describes is hidden. */
  artifact?: { title?: string; description?: string; tips?: string[] };

  loopTo?: string;
  loopLabel?: string;
  exitLabel?: string;

  onEnter?: () => void;
  onComplete?: () => void;
}

export interface TourTheme {
  accent: string;
  gradient?: string;
}

export interface TourConfig {
  id: string;
  label: string;
  steps: TourStep[];
  storageKey: string;
  autoStart?: boolean;
  autoStartDelay?: number;
  /** Wait to open until the first-visit questions are answered or skipped (lib/onboarding/state.ts). */
  afterOnboarding?: boolean;
  /** Open on a guest's first visit (guests never get the `autoStart` tours). */
  guestAutoStart?: boolean;
  /** About something only an account has: left out of a guest's lists. */
  accountOnly?: boolean;
  /** About something the Claude artifact hides or cannot reach (no account, no internet): left out of its lists. */
  artifactHidden?: boolean;
  /** Runs when the tour is finished or closed: shut the dialogs and menus it opened. */
  onEnd?: () => void;
  theme?: TourTheme;
  /** URL pathname patterns this tour is relevant on. `*` matches one path segment. Empty = show everywhere. */
  routes?: string[];
}

interface TourState {
  isActive: boolean;
  currentStep: number;
}

export interface TourHookReturn {
  /** The tour's id: its words are looked up under `tours.<id>` in the UI language. */
  tourId: string;
  isActive: boolean;
  currentStep: number;
  step: TourStep | undefined;
  targetRect: DOMRect | null;
  isFirstStep: boolean;
  isLastStep: boolean;
  totalSteps: number;
  /** The steps the counter and the dots count: in the Claude artifact, not the ones it skips. */
  countedSteps: number[];
  waitForMet: boolean;
  start: () => void;
  next: () => void;
  prev: () => void;
  skip: () => void;
  goToStep: (index: number) => void;
  loop: () => void;
}

export function createTour(config: TourConfig) {
  const { steps, storageKey, autoStart = false, autoStartDelay = 500 } = config;

  let tourState: TourState = { isActive: false, currentStep: 0 };
  /** The steps shown since the tour was started: Back and the dots return to them. */
  let shown = new Set<number>();
  const listeners = new Set<() => void>();

  function emitChange() {
    listeners.forEach((l) => l());
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getSnapshot(): TourState {
    return tourState;
  }

  function setTourState(updates: Partial<TourState>) {
    const wasActive = tourState.isActive;
    tourState = { ...tourState, ...updates };
    if (tourState.isActive) shown.add(tourState.currentStep);
    else shown = new Set();
    if (updates.isActive !== undefined && updates.isActive !== wasActive) {
      activeTourCount += updates.isActive ? 1 : -1;
      if (activeTourCount < 0) activeTourCount = 0;
    }
    emitChange();
  }

  function resolveStepIndex(targetIndex: number, direction: 1 | -1 = 1): number {
    // skipIf callbacks query the DOM; on the server there is nothing to skip.
    if (typeof document === "undefined") return targetIndex;
    return resolveStep(steps, targetIndex, direction, shown, isClaudeArtifact());
  }

  function startTour() {
    const first = resolveStepIndex(0);
    if (first < 0 || first >= steps.length) return;
    setTourState({ isActive: true, currentStep: first });
    const step = steps[first];
    step?.onEnter?.();
  }

  function stopTour() {
    setTourState({ isActive: false });
  }

  function resetTour() {
    localStorage.removeItem(storageKey);
    stopTour();
  }

  function isTourCompleted(): boolean {
    return localStorage.getItem(storageKey) === "true";
  }

  function jumpToStep(index: number) {
    const resolved = resolveStepIndex(index);
    setTourState({ isActive: true, currentStep: resolved });
    const step = steps[resolved];
    step?.onEnter?.();
  }

  function useTour(): TourHookReturn {
    const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    const [targetRect, setTargetRect] = useState<DOMRect | null>(null);
    const [waitForMet, setWaitForMet] = useState(false);

    const step = steps[state.currentStep];
    // An idle tour (always the case during SSR) renders nothing that depends on
    // these, so skip the DOM-reading skipIf walk until the tour is running.
    const isFirstStep = state.isActive
      ? resolveStepIndex(state.currentStep - 1, -1) < 0
      : state.currentStep === 0;
    const isLastStep =
      state.currentStep >= steps.length - 1 ||
      (state.isActive &&
        resolveStepIndex(state.currentStep + 1, 1) >= steps.length);

    const updateTargetRect = useCallback(() => {
      if (!step?.target) {
        setTargetRect(null);
        return;
      }
      const el = findStepTarget(step);
      setTargetRect(el ? visibleTargetRect(el) : null);
    }, [step]);

    // Bring the target into sight once per step (a row low in a scrolled list,
    // a section under a panel's fold). Later polls only track where it moved.
    useEffect(() => {
      if (!state.isActive || !step?.target) return;
      const selector = step.target;
      const current = step;
      // A target inside a folded rail section is not in the page: unfold it.
      const section = railSectionForTarget(selector);
      if (section) requestRailSection(section, false);
      // "nearest" also scrolls a panel's own list (the pipeline drawer) and
      // does nothing when the element is already in sight. The panel may still
      // be opening, so look again for a moment until the target is there.
      let tries = 0;
      let timer = setTimeout(function look() {
        const el = findTourTarget(selector);
        if (el) scrollIntoSight(el);
        else if (++tries < 12) timer = setTimeout(look, 250);
        else {
          const fallback = findStepTarget(current);
          if (fallback) scrollIntoSight(fallback);
        }
      }, 250);
      return () => clearTimeout(timer);
    }, [state.isActive, state.currentStep, step]);

    useEffect(() => {
      if (!state.isActive) return;
      updateTargetRect();
      const handleResize = () => updateTargetRect();
      window.addEventListener("resize", handleResize);
      const interval = setInterval(updateTargetRect, 100);
      return () => {
        window.removeEventListener("resize", handleResize);
        clearInterval(interval);
      };
    }, [state.isActive, state.currentStep, updateTargetRect]);

    // MutationObserver for waitFor / waitForRemoval
    useEffect(() => {
      if (!state.isActive || !step) return;

      setWaitForMet(false);

      const selector = step.waitFor;
      const removalSelector = step.waitForRemoval;

      if (!selector && !removalSelector) {
        setWaitForMet(true);
        return;
      }

      if (selector && document.querySelector(selector)) {
        setWaitForMet(true);
        return;
      }
      if (removalSelector && !document.querySelector(removalSelector)) {
        setWaitForMet(true);
        return;
      }

      const observer = new MutationObserver(() => {
        if (selector && document.querySelector(selector)) {
          setWaitForMet(true);
          observer.disconnect();
        }
        if (removalSelector && !document.querySelector(removalSelector)) {
          setWaitForMet(true);
          observer.disconnect();
        }
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-tour", "class", "style"],
      });

      return () => observer.disconnect();
    }, [state.isActive, state.currentStep, step]);

    const start = useCallback(() => {
      startTour();
    }, []);

    const advanceTo = useCallback(
      (targetIndex: number) => {
        step?.onComplete?.();
        const resolved = resolveStepIndex(targetIndex);
        if (resolved >= steps.length) {
          localStorage.setItem(storageKey, "true");
          setTourState({ isActive: false });
          config.onEnd?.();
        } else {
          setTourState({ currentStep: resolved });
          steps[resolved]?.onEnter?.();
        }
      },
      [step],
    );

    const next = useCallback(() => {
      if (isLastStep) {
        localStorage.setItem(storageKey, "true");
        setTourState({ isActive: false });
        config.onEnd?.();
        step?.onComplete?.();
      } else {
        advanceTo(state.currentStep + 1);
      }
    }, [isLastStep, state.currentStep, advanceTo, step]);

    const prev = useCallback(() => {
      const resolved = resolveStepIndex(state.currentStep - 1, -1);
      if (resolved >= 0 && resolved < steps.length) {
        setTourState({ currentStep: resolved });
        steps[resolved]?.onEnter?.();
      }
    }, [state.currentStep]);

    const skip = useCallback(() => {
      localStorage.setItem(storageKey, "true");
      setTourState({ isActive: false });
      config.onEnd?.();
    }, []);

    // The highlighted control was used: carry on once what it opens is here.
    // It has to be missing first, or a panel still closing would count.
    useEffect(() => {
      const selector = step?.advanceOn;
      if (!state.isActive || !selector) return;
      let missing = !document.querySelector(selector);
      const timer = setInterval(() => {
        const there = !!document.querySelector(selector);
        if (!there) missing = true;
        else if (missing) {
          clearInterval(timer);
          next();
        }
      }, 100);
      return () => clearInterval(timer);
    }, [state.isActive, step, next]);

    const goToStep = useCallback((index: number) => {
      if (index < 0 || index >= steps.length) return;
      const resolved = resolveStepIndex(index);
      if (resolved < 0 || resolved >= steps.length) return;
      setTourState({ currentStep: resolved });
      steps[resolved]?.onEnter?.();
    }, []);

    const loop = useCallback(() => {
      if (!step?.loopTo) return;
      const targetIdx = steps.findIndex((s) => s.id === step.loopTo);
      if (targetIdx >= 0) {
        step.onComplete?.();
        const resolved = resolveStepIndex(targetIdx);
        setTourState({ currentStep: resolved });
        steps[resolved]?.onEnter?.();
      }
    }, [step]);

    // Auto-start on first visit, on the routes this tour is for.
    useEffect(() => {
      // A guest gets only the tours written for a first visit without an account.
      if (!(getEditorHost().identity.promptForAccount ? config.guestAutoStart === true : autoStart)) return;
      if (typeof window !== "undefined" && !matchesRoute(config.routes, window.location.pathname)) {
        return;
      }
      if (localStorage.getItem(storageKey)) return;
      if (!getEditorHost().identity.promptForAccount) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const open = () => {
          timer = setTimeout(() => startTour(), autoStartDelay);
        };
        if (!config.afterOnboarding || onboardingSettled()) {
          open();
          return () => clearTimeout(timer);
        }
        const poll = setInterval(() => {
          if (!onboardingSettled()) return;
          clearInterval(poll);
          open();
        }, 200);
        return () => {
          clearInterval(poll);
          clearTimeout(timer);
        };
      }
      // A guest first meets the landing page and then the guest panel
      // (AccountHub); the tour waits until both are out of the way.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = setInterval(() => {
        if (guestLandingOpen() || !guestPanelDismissed() || isAnyTourActive()) return;
        clearInterval(poll);
        timer = setTimeout(() => {
          if (!isAnyTourActive() && !localStorage.getItem(storageKey)) startTour();
        }, autoStartDelay);
      }, 500);
      return () => {
        clearInterval(poll);
        if (timer) clearTimeout(timer);
      };
    }, []);

    // Drop an in-progress overlay when this tour no longer applies to the route.
    useEffect(() => {
      if (!state.isActive) return;
      const pathname = typeof window !== "undefined" ? window.location.pathname : "";
      if (!matchesRoute(config.routes, pathname)) {
        stopTour();
      }
    }, [state.isActive]);

    // Keyboard navigation — capture phase so we win over editor shortcuts.
    useEffect(() => {
      if (!state.isActive) return;
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          skip();
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          prev();
          return;
        }
        if (e.key === "ArrowRight") {
          if (!step?.nextDisabled || waitForMet) {
            e.preventDefault();
            e.stopPropagation();
            next();
          }
          return;
        }
        if (e.key === "Enter") {
          if (isTypingTarget(e.target)) return;
          // Enter on one of the card's own buttons (Back, Skip, a dot) presses that button.
          if (e.target instanceof Element && e.target.closest("[data-tour-card] button")) return;
          if (!step?.nextDisabled || waitForMet) {
            e.preventDefault();
            e.stopPropagation();
            next();
          }
        }
      };
      window.addEventListener("keydown", handleKeyDown, true);
      return () => window.removeEventListener("keydown", handleKeyDown, true);
    }, [state.isActive, next, prev, skip, step, waitForMet]);

    return {
      tourId: config.id,
      isActive: state.isActive,
      currentStep: state.currentStep,
      step,
      targetRect,
      isFirstStep,
      isLastStep,
      totalSteps: steps.length,
      countedSteps: steps.flatMap((s, i) => (s.artifactSkip && isClaudeArtifact() ? [] : [i])),
      waitForMet,
      start,
      next,
      prev,
      skip,
      goToStep,
      loop,
    };
  }

  return {
    useTour,
    startTour,
    stopTour,
    resetTour,
    isTourCompleted,
    jumpToStep,
    config,
  };
}
