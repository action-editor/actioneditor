import { create } from "zustand";

type InspirationState = {
	isOpen: boolean;
	libraryId: string | null;
	open: (opts?: { libraryId?: string | null }) => void;
	close: () => void;
};

export const useInspirationStore = create<InspirationState>((set) => ({
	isOpen: false,
	libraryId: null,
	open: (opts) => set({ isOpen: true, libraryId: opts?.libraryId ?? null }),
	close: () => set({ isOpen: false }),
}));
