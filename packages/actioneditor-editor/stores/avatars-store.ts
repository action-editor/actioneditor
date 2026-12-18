import { create } from "zustand";
import { getEditorHost } from "@/packages/editor-host";

export type AvatarPublic = {
	id: string;
	name: string;
	subjectKind: "ai" | "human";
	sourceImages: Array<import("@/lib/avatar/types").AvatarMediaRef>;
	generationPrompts: string[];
	platforms: Array<import("@/lib/avatar/types").AvatarPlatform>;
	voiceId: string | null;
	voiceSampleUrls: string[];
	modelUrl?: string | null;
	interests?: string | null;
	bio?: string | null;
	shared: boolean;
	role: string;
	clips: Array<{
		id: string;
		kind: string;
		url: string;
		name: string | null;
		look?: Partial<import("@/lib/avatar/types").AvatarMediaRef> | null;
		posts: Array<{ id: string; socialConnectionId: string; postedAt: string; source: string }>;
	}>;
	createdAt: string;
	updatedAt: string;
};

type State = {
	avatars: AvatarPublic[];
	loading: boolean;
	error: string | null;
	loaded: boolean;
	fetchAvatars: () => Promise<void>;
	invalidate: () => void;
};

export const useAvatarsStore = create<State>((set, get) => ({
	avatars: [],
	loading: false,
	error: null,
	loaded: false,
	async fetchAvatars() {
		if (get().loading) return;
		// A guest's avatars are kept in this browser (services/local-avatars.ts) and ask nobody.
		if (!getEditorHost().libraries.account) {
			set({ loading: true, error: null });
			try {
				const { listLocalAvatars } = await import("../services/local-avatars");
				set({ avatars: await listLocalAvatars(), loading: false, loaded: true });
			} catch (e) {
				set({ avatars: [], loading: false, loaded: true, error: e instanceof Error ? e.message : "Failed to load avatars" });
			}
			return;
		}
		set({ loading: true, error: null });
		try {
			const res = await fetch("/api/avatars", { credentials: "include" });
			const json = await res.json();
			if (!res.ok) throw new Error(json.error || "Failed to load avatars");
			set({ avatars: (json.avatars as AvatarPublic[]) ?? [], loading: false, loaded: true });
		} catch (e) {
			set({
				loading: false,
				error: e instanceof Error ? e.message : "Failed to load avatars",
			});
		}
	},
	invalidate() {
		set({ loaded: false });
	},
}));
