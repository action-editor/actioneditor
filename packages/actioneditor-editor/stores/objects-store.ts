import { create } from "zustand";

export type ObjectPublic = {
	id: string;
	name: string;
	photos: Array<{ url: string; name?: string; kind?: "photo" | "glb_frame" | "model" }>;
	videos: Array<{ url: string; name?: string }>;
	modelUrl: string | null;
	generationPrompts: string[];
	platformName: string | null;
	platformUrl: string | null;
	price: number | null;
	salesDescription: string | null;
	shared: boolean;
	role: string;
	createdAt: string;
	updatedAt: string;
};

type State = {
	objects: ObjectPublic[];
	loading: boolean;
	error: string | null;
	loaded: boolean;
	fetchObjects: () => Promise<void>;
	invalidate: () => void;
};

export const useObjectsStore = create<State>((set, get) => ({
	objects: [],
	loading: false,
	error: null,
	loaded: false,
	async fetchObjects() {
		if (get().loading) return;
		set({ loading: true, error: null });
		try {
			// A guest's objects, and an account's kept on this computer, are in this browser (services/local-library.ts).
			const { libraryFetch } = await import("../services/local-library");
			const res = await libraryFetch("/api/objects", { credentials: "include" });
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || "Failed to load objects");
			set({ objects: (json.objects as ObjectPublic[]) ?? [], loading: false, loaded: true });
		} catch (e) {
			set({
				loading: false,
				error: e instanceof Error ? e.message : "Failed to load objects",
			});
		}
	},
	invalidate() {
		set({ loaded: false });
	},
}));
