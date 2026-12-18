import { useState, useEffect, useCallback } from "react";

/**
 * Layout breakpoints for the editor interface.
 *
 * - "mobile"   (< 640px)  — Extremely narrow (phones). Only the left
 *   icon rail plus a single full-width panel are shown at a time; the top nav
 *   collapses into a hamburger. Implies all "compact" behavior too.
 * - "compact"  (640–899px) — Side panels become overlay drawers; only Preview visible.
 * - "narrow"   (900–1279px) — Side panels shrink to w-56 (224px).
 * - "standard" (≥ 1280px) — Full layout with w-80 (320px) side panels.
 */
export type LayoutMode = "mobile" | "compact" | "narrow" | "standard";

const BREAKPOINT_MOBILE = 640;
const BREAKPOINT_COMPACT = 900;
const BREAKPOINT_NARROW = 1280;

export function getLayoutMode(width: number): LayoutMode {
  if (width < BREAKPOINT_MOBILE) return "mobile";
  if (width < BREAKPOINT_COMPACT) return "compact";
  if (width < BREAKPOINT_NARROW) return "narrow";
  return "standard";
}

export function useResponsiveLayout() {
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    typeof window !== "undefined"
      ? getLayoutMode(window.innerWidth)
      : "standard",
  );

  const update = useCallback(() => {
    setLayoutMode(getLayoutMode(window.innerWidth));
  }, []);

  useEffect(() => {
    window.addEventListener("resize", update);
    // Also fire once on mount in case SSR size differs
    update();
    return () => window.removeEventListener("resize", update);
  }, [update]);

  return {
    layoutMode,
    // Mobile is a stricter form of compact — keep isCompact true so all the
    // existing compact drawers / hidden-panel / compact-toolbar behavior still
    // applies, and layer the single-panel + hamburger behavior on top via
    // isMobile.
    isCompact: layoutMode === "compact" || layoutMode === "mobile",
    isMobile: layoutMode === "mobile",
    isNarrow: layoutMode === "narrow",
    isStandard: layoutMode === "standard",
  };
}
