/**
 * Effective brand guide for the open pipeline — Generate Image and MCP
 * browser jobs read this because they have no pipeline id of their own.
 */

import { create } from "zustand";
import { applyBrandGuideToPrompt, type BrandGuide } from "@/lib/pipeline/brand-guide";

type PipelineBrandGuideState = {
	pipelineId: string | null;
	effective: BrandGuide;
	setEffective: (pipelineId: string, effective: BrandGuide) => void;
	reset: () => void;
};

export const usePipelineBrandGuideStore = create<PipelineBrandGuideState>(
	(set) => ({
		pipelineId: null,
		effective: {},
		setEffective: (pipelineId, effective) => set({ pipelineId, effective }),
		reset: () => set({ pipelineId: null, effective: {} }),
	}),
);

/** Append the open pipeline's brand block. Empty guide is a no-op. */
export function applyOpenPipelineBrandToPrompt(prompt: string): string {
	return applyBrandGuideToPrompt(
		prompt,
		usePipelineBrandGuideStore.getState().effective,
	);
}
