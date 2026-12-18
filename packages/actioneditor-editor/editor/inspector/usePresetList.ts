import { useSyncExternalStore } from "react";
import type { PresetRegistry } from "@actioneditor/core";

/**
 * A preset family's list — built-ins first, then what preset packs registered —
 * re-read when a pack is installed or removed while the panel is open.
 *
 * A panel lists a family through this, not through the family's built-in
 * array, or an installed preset is missing from it (core's
 * presets/preset-registry.ts).
 */
export function usePresetList<T extends { id: string }>(
  registry: PresetRegistry<T>,
): readonly T[] {
  return useSyncExternalStore(registry.onChanged, registry.list, registry.list);
}
