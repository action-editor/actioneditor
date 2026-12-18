import { machineForJobs } from "../services/gpu-machine";
import { create } from "zustand";
import { getEditorHost } from "@/packages/editor-host";
import type { LibrarySourceHint } from "../editor/LibraryFilePicker";

/**
 * Which way the modal is making a video.
 *
 * `storyline` is the cloud path — scenes, prompts, a queued render. `interview`
 * is a street interview on an interview 3090. `local` runs the browser
 * I2V model on this machine.
 */
export type GenerateVideoMode = "storyline" | "interview" | "local" | "machine";

/** Mount point so Generate Image can expand in this modal instead of a second overlay. */
export const GENERATE_VIDEO_IMAGE_HOST_ID = "generate-video-image-host";

type OpenOptions = {
	mode?: GenerateVideoMode;
	/** Library still the Local tab starts from, when opened from one. */
	localStillMediaId?: string;
};

type GenerateVideoState = {
	isOpen: boolean;
	/**
	 * The pipeline the editor has selected, or null when none is.
	 *
	 * Storylines belong to the user rather than to a pipeline, so the panel is
	 * fully usable with no pipeline at all — one only adds pinning and files the
	 * generate run under that pipeline.
	 */
	pipelineId: string | null;
	/**
	 * Files checked under that pipeline's Sources, as one-click picks for a hop's
	 * start and end stills and for Local's still.
	 *
	 * Published alongside `pipelineId` rather than fetched here: the editor
	 * already holds the pipeline list, and a modal that refetched it would show
	 * an empty picker for the first second every time it opened.
	 */
	sourceFiles: LibrarySourceHint[];
	mode: GenerateVideoMode;
	localStillMediaId: string | null;
	/** The seed box Storyline and Street Interview share (blank: random), which Prompts → Use seed fills. */
	seedText: string;
	setSeedText: (text: string) => void;
	open: (opts?: OpenOptions) => void;
	close: () => void;
	setMode: (mode: GenerateVideoMode) => void;
	setPipelineId: (pipelineId: string | null) => void;
	setSourceFiles: (sourceFiles: LibrarySourceHint[]) => void;
};

export const useGenerateVideoStore = create<GenerateVideoState>((set) => ({
	isOpen: false,
	pipelineId: null,
	sourceFiles: [],
	mode: "storyline",
	localStillMediaId: null,
	seedText: "",
	setSeedText: (seedText) => set({ seedText }),
	/**
	 * Opening with no options lands on Storyline.
	 *
	 * The plain call is the toolbar's, which means "make a video" rather than
	 * "carry on where I was"; a remembered Local tab would put whoever pressed it
	 * in front of a file picker instead of the scene builder.
	 */
	open: (opts) =>
		set({
			isOpen: true,
			// A guest's videos are made on this device (the Local tab), or on their
			// own GPU machine when one is connected for it.
			mode: opts?.mode ?? (!getEditorHost().compute.cloud ? (machineForJobs() ? "machine" : "local") : "storyline"),
			localStillMediaId: opts?.localStillMediaId ?? null,
		}),
	close: () => set({ isOpen: false }),
	setMode: (mode) => set({ mode }),
	setPipelineId: (pipelineId) => set({ pipelineId }),
	setSourceFiles: (sourceFiles) => set({ sourceFiles }),
}));
