import { create } from "zustand";
import type { SetPlacement, SetRoom } from "@/lib/sets/types";

export type SetPublic = {
	id: string;
	name: string;
	coverUrl: string | null;
	rooms: SetRoom[];
	placements: SetPlacement[];
	walkerAvatarId: string | null;
	startRoomId: string | null;
	tourEnabled: boolean;
	generatingRoomIds: string[];
	shared: boolean;
	role: string;
	createdAt: string;
	updatedAt: string;
};

type State = {
	sets: SetPublic[];
	loading: boolean;
	error: string | null;
	loaded: boolean;
	fetchSets: () => Promise<void>;
	invalidate: () => void;
};

export const useSetsStore = create<State>((set, get) => ({
	sets: [],
	loading: false,
	error: null,
	loaded: false,
	async fetchSets() {
		if (get().loading) return;
		set({ loading: true, error: null });
		try {
			// A guest's sets, and an account's kept on this computer, are in this browser (services/local-library.ts).
			const { libraryFetch } = await import("../services/local-library");
			const res = await libraryFetch("/api/sets", { credentials: "include" });
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || "Failed to load sets");
			set({ sets: (json.sets as SetPublic[]) ?? [], loading: false, loaded: true });
		} catch (e) {
			set({
				loading: false,
				error: e instanceof Error ? e.message : "Failed to load sets",
			});
		}
	},
	invalidate() {
		set({ loaded: false });
	},
}));
