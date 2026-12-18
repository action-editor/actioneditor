import { create } from "zustand";
import type { LibrarySourceHint } from "../editor/LibraryFilePicker";

/**
 * Voices — the Sources voice picker as a modal.
 *
 * Same split as Generate Video: the toolbar and the Sources button only open
 * this, and the pipeline the editor has selected is published here so neither
 * caller has to thread it down. Voice ids are the pipeline's own; hydrate-once
 * so a list refetch cannot clobber a tick the user just made.
 */

type VoicesState = {
	isOpen: boolean;
	pipelineId: string | null;
	sourceFiles: LibrarySourceHint[];
	/** The voice ids this pipeline uses. */
	voiceIds: string[];
	/** Pipeline whose `voiceIds` have been loaded or edited this session. */
	hydratedPipelineId: string | null;
	/** Shared-pipeline viewers only see voices already selected. */
	restrictToSelection: boolean;
	open: () => void;
	close: () => void;
	setPipelineId: (pipelineId: string | null) => void;
	setSourceFiles: (sourceFiles: LibrarySourceHint[]) => void;
	setRestrictToSelection: (restrictToSelection: boolean) => void;
	setVoiceIds: (voiceIds: string[]) => void;
	hydrateVoiceIds: (voiceIds: string[]) => void;
	replaceVoiceIds: (voiceIds: string[]) => void;
};

export const useVoicesStore = create<VoicesState>((set, get) => ({
	isOpen: false,
	pipelineId: null,
	sourceFiles: [],
	voiceIds: [],
	hydratedPipelineId: null,
	restrictToSelection: false,
	open: () => set({ isOpen: true }),
	close: () => set({ isOpen: false }),
	setPipelineId: (pipelineId) =>
		set((s) =>
			s.pipelineId === pipelineId
				? { pipelineId }
				: { pipelineId, voiceIds: [], hydratedPipelineId: null },
		),
	setSourceFiles: (sourceFiles) => set({ sourceFiles }),
	setRestrictToSelection: (restrictToSelection) => set({ restrictToSelection }),
	setVoiceIds: (voiceIds) =>
		set({ voiceIds, hydratedPipelineId: get().pipelineId }),
	hydrateVoiceIds: (voiceIds) => {
		const { pipelineId, hydratedPipelineId } = get();
		if (!pipelineId || hydratedPipelineId === pipelineId) return;
		set({ voiceIds, hydratedPipelineId: pipelineId });
	},
	replaceVoiceIds: (voiceIds) => {
		if (!get().pipelineId) return;
		set({ voiceIds, hydratedPipelineId: get().pipelineId });
	},
}));
