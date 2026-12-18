/**
 * The one side panel a plugin can show in the editor.
 *
 * Three parties meet here. The broker (./broker.ts) says which plugin's panel
 * is open. The editor's layout (editor/PluginPanel.tsx) draws the panel's
 * frame, its title and its close button, and hands over the element the
 * plugin's page belongs in (the slot). The broker then lays the plugin's
 * `<iframe>` over that slot.
 *
 * Over it, not into it: an `<iframe>` that is moved in the document is loaded
 * again, which would restart the plugin and lose what it was showing. So the
 * frame stays where the broker made it and is only positioned.
 *
 * This file imports nothing that runs, like ./status.ts: where there is no
 * broker the panel is never open.
 */

export interface PluginPanelState {
	/** The plugin whose panel is open. */
	id: string;
	/** Its name, for the panel's title. */
	name: string;
	/** The panel's own label from the plugin's manifest, when it has one. */
	label: string | null;
}

interface PanelActions {
	close(): void;
	/** Move the keyboard into the plugin's page. */
	focus(): void;
	/** The slot was made, moved or removed. */
	place(): void;
}

let open: PluginPanelState | null = null;
let slot: HTMLElement | null = null;
let actions: PanelActions | null = null;
const listeners = new Set<() => void>();

export function subscribePluginPanel(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/** The same object until it changes, so it can be handed to `useSyncExternalStore`. */
export function getPluginPanel(): PluginPanelState | null {
	return open;
}

/** The broker opens, renames or closes (null) the panel. */
export function setPluginPanel(next: PluginPanelState | null): void {
	if (open === next) return;
	if (open && next && open.id === next.id && open.name === next.name && open.label === next.label) return;
	open = next;
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

export function setPluginPanelActions(next: PanelActions | null): void {
	actions = next;
}

/** The panel's close button. */
export function closePluginPanel(): void {
	actions?.close();
}

/** Move the keyboard into the plugin's page. */
export function focusPluginPanel(): void {
	actions?.focus();
}

/** The layout hands over (or takes away) the element the plugin's page is laid over. */
export function setPluginPanelSlot(el: HTMLElement | null): void {
	if (slot === el) return;
	slot = el;
	actions?.place();
}

export function getPluginPanelSlot(): HTMLElement | null {
	return slot;
}

/** The slot's place changed without the element changing (the layout knows; the broker also watches its size). */
export function pluginPanelMoved(): void {
	actions?.place();
}
