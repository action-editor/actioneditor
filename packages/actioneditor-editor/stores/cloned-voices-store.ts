import { create } from "zustand";
import { getEditorHost } from "@/packages/editor-host";
import { invalidateSpeakerEncoding } from "@/lib/tts/chatterbox-client";

export type ClonedVoice = {
	id: string;
	uuid: string;
	name: string;
	language: string;
	gender: string | null;
	referenceAudioUrl: string;
	sampleUrls: string[];
	previewUrl: string | null;
	exaggeration: number;
	shared: boolean;
	role: string;
	engine: "chatterbox";
};

type State = {
	voices: ClonedVoice[];
	loading: boolean;
	error: string | null;
	loaded: boolean;
	fetchVoices: () => Promise<void>;
	addLocal: (voice: ClonedVoice) => void;
	updateLocal: (voice: ClonedVoice) => void;
	removeLocal: (id: string) => void;
	invalidate: () => void;
};

export const useClonedVoicesStore = create<State>((set, get) => ({
	voices: [],
	loading: false,
	error: null,
	loaded: false,

	async fetchVoices() {
		if (get().loading) return;
		set({ loading: true, error: null });
		try {
			let next: ClonedVoice[];
			if (!getEditorHost().libraries.account) {
				// A guest's clones live in this browser.
				const { listLocalVoices } = await import("../services/local-voices");
				next = await listLocalVoices();
			} else {
				const res = await fetch("/api/cloned-voices", { credentials: "include" });
				const json = await res.json();
				if (!res.ok) throw new Error(json.error || "Failed to load cloned voices");
				next = (json.voices as ClonedVoice[]) ?? [];
			}
			// Reconcile cached speaker embeddings. A voice whose reference audio
			// changed — or that disappeared — must drop its embedding or TTS keeps
			// synthesizing with the old clone. This is the only path that catches
			// edits made outside this tab (PATCH from another session, MCP, admin).
			for (const before of get().voices) {
				const after = next.find((v) => v.uuid === before.uuid);
				if (!after || after.referenceAudioUrl !== before.referenceAudioUrl) {
					invalidateSpeakerEncoding(before.uuid);
					invalidateSpeakerEncoding(before.id);
				}
			}
			set({ voices: next, loading: false, loaded: true });
		} catch (e) {
			set({
				loading: false,
				error: e instanceof Error ? e.message : "Failed to load cloned voices",
			});
		}
	},

	addLocal(voice) {
		set((s) => ({
			voices: [voice, ...s.voices.filter((v) => v.id !== voice.id)],
			loaded: true,
		}));
	},

	updateLocal(voice) {
		set((s) => ({
			voices: s.voices.map((v) => (v.id === voice.id || v.uuid === voice.uuid ? voice : v)),
		}));
	},

	removeLocal(id) {
		const prev = get().voices.find((v) => v.id === id || v.uuid === id);
		if (prev) {
			invalidateSpeakerEncoding(prev.uuid);
			invalidateSpeakerEncoding(prev.id);
		} else {
			invalidateSpeakerEncoding(id);
		}
		set((s) => ({ voices: s.voices.filter((v) => v.id !== id && v.uuid !== id) }));
	},

	invalidate() {
		set({ loaded: false });
	},
}));
