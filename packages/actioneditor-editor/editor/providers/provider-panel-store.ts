/**
 * Whether the AI accounts panel is open (it is a tab of the Generate window), which account it
 * opens on, and the panel's one request to the toolbar: open the Keys window on its AI accounts
 * tab, where a key is typed.
 */

import { create } from "zustand";

interface ProviderPanelState {
	isOpen: boolean;
	/** The account to show first; null opens on the first connected one. */
	providerId: string | null;
	/** Goes up by one each time the panel asks for the Keys window. The toolbar opens it. */
	keysAsk: number;
	open: (providerId?: string | null) => void;
	close: () => void;
	askForKeys: () => void;
}

export const useProviderPanelStore = create<ProviderPanelState>((set) => ({
	isOpen: false,
	providerId: null,
	keysAsk: 0,
	open: (providerId) => set({ isOpen: true, providerId: providerId || null }),
	close: () => set({ isOpen: false }),
	askForKeys: () => set((s) => ({ keysAsk: s.keysAsk + 1 })),
}));
