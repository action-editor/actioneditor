/**
 * Whether the AI accounts panel is open (it is a tab of the Generate window) and which account it
 * opens on. The accounts' keys are typed in Settings → Keys (settings/open-keys.ts).
 */

import { create } from "zustand";

interface ProviderPanelState {
	isOpen: boolean;
	/** The account to show first; null opens on the first connected one. */
	providerId: string | null;
	open: (providerId?: string | null) => void;
	close: () => void;
}

export const useProviderPanelStore = create<ProviderPanelState>((set) => ({
	isOpen: false,
	providerId: null,
	open: (providerId) => set({ isOpen: true, providerId: providerId || null }),
	close: () => set({ isOpen: false }),
}));
