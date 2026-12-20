import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useUIStore } from "../stores/ui-store";
import type { TourConfig, TourHookReturn } from "./createTour";

interface RegisteredTour {
  config: TourConfig;
  useTour: () => TourHookReturn;
  startTour: () => void;
  stopTour: () => void;
  resetTour: () => void;
  isTourCompleted: () => boolean;
  jumpToStep: (index: number) => void;
}

const registry: RegisteredTour[] = [];

export function registerTour(tour: RegisteredTour) {
  if (!registry.find((t) => t.config.id === tour.config.id)) {
    registry.push(tour);
  }
}

export function getRegisteredTours(): RegisteredTour[] {
  const guest = useUIStore.getState().sessionMode === "guest";
  const inArtifact = isClaudeArtifact();
  return registry.filter((t) => !(guest && t.config.accountOnly) && !(inArtifact && t.config.artifactHidden));
}

export function getTourById(id: string): RegisteredTour | undefined {
  return registry.find((t) => t.config.id === id);
}

export type { RegisteredTour };
