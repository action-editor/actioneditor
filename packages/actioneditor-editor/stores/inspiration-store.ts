import { create } from "zustand";

type InspirationState = {
	isOpen: boolean;
	libraryId: string | null;
	/** Open on Content Ideas. */
	ideas: boolean;
	open: (opts?: { libraryId?: string | null; ideas?: boolean }) => void;
	close: () => void;
};

export const useInspirationStore = create<InspirationState>((set) => ({
	isOpen: false,
	libraryId: null,
	ideas: false,
	open: (opts) => set({ isOpen: true, libraryId: opts?.libraryId ?? null, ideas: opts?.ideas === true }),
	close: () => set({ isOpen: false }),
}));
