/**
 * What the Motion graphics panel shares with the rest of the editor: the Media
 * Library's highlighted item, lifted out of ProjectAssetsSections so a kind's
 * MEDIA slot can fill from it (a library highlight only, not the timeline
 * selection), and the target the panel's form is picking on the preview.
 */

import { create } from "zustand";
import type { TargetBox } from "./panel-model";

interface GraphicsSelectionState {
	highlightedMediaId: string | null;
	setHighlightedMediaId: (id: string | null) => void;
	/** Set while the preview is taking a press for a form's target field. */
	targetPick: ((box: TargetBox) => void) | null;
	startTargetPick: (onPick: (box: TargetBox) => void) => void;
	cancelTargetPick: () => void;
	/** The box the open form's target field holds, outlined on the preview. */
	targetOutline: TargetBox | null;
	setTargetOutline: (box: TargetBox | null) => void;
}

export const useGraphicsSelectionStore = create<GraphicsSelectionState>((set) => ({
	highlightedMediaId: null,
	setHighlightedMediaId: (id) => set({ highlightedMediaId: id }),
	targetPick: null,
	startTargetPick: (onPick) => set({ targetPick: onPick }),
	cancelTargetPick: () => set({ targetPick: null }),
	targetOutline: null,
	setTargetOutline: (box) => set({ targetOutline: box }),
}));
