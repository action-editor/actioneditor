import { create } from "zustand";
import { useGenerateVideoStore } from "./generate-video-store";

export type GenerateImageUse = {
	label: string;
	onUse: (still: { url: string; mediaId: string | null }) => void;
};

/** Which of the panel's tabs to land on. */
export type GenerateImageMode = "text" | "refs";

type OpenOptions = {
	/** Offered beside each result, for callers that want the image back. */
	useAction?: GenerateImageUse | null;
	mode?: GenerateImageMode;
};

/**
 * A run on the person's own compute (Hugging Face, My GPU, Local AI). It lives here rather than
 * in the window, so closing the window does not lose it: the run goes on, and the window shows it
 * again when it opens. `seen` marks an ending the window has already shown.
 */
export type MachineRun =
	| { status: "running"; caption: string | null; stop: AbortController }
	| { status: "done"; stills: { url: string; mediaId: string | null }[]; seed: number | null; onDevice: boolean; seen: boolean }
	| { status: "failed"; error: string; seen: boolean };

type GenerateImageState = {
	isOpen: boolean;
	/**
	 * True when this open happened while Generate Video was already showing,
	 * so the still maker expands inside that tab instead of taking the Image tab.
	 */
	embedWithVideo: boolean;
	useAction: GenerateImageUse | null;
	mode: GenerateImageMode;
	open: (opts?: OpenOptions) => void;
	close: () => void;
	machineRun: MachineRun | null;
	setMachineRun: (run: MachineRun | null) => void;
};

/** Whether a run on the person's own compute is going: the window then keeps out of the way of stray clicks. */
export function machineRunGoing(): boolean {
	return useGenerateImageStore.getState().machineRun?.status === "running";
}

export const useGenerateImageStore = create<GenerateImageState>((set) => ({
	isOpen: false,
	embedWithVideo: false,
	useAction: null,
	mode: "text",
	/**
	 * Opening with no options lands on Text.
	 *
	 * That is the toolbar's call, which means "make me an image" rather than
	 * "carry on where I was".
	 */
	open: (opts) =>
		set({
			isOpen: true,
			embedWithVideo: useGenerateVideoStore.getState().isOpen,
			useAction: opts?.useAction ?? null,
			mode: opts?.mode ?? "text",
		}),
	close: () =>
		set({
			isOpen: false,
			embedWithVideo: false,
			useAction: null,
			mode: "text",
		}),
	machineRun: null,
	setMachineRun: (machineRun) => set({ machineRun }),
}));
