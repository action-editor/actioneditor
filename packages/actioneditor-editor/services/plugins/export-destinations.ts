/**
 * The "Send to…" rows plugins add to the export-complete dialog.
 *
 * A row exists while a running plugin has a function waiting for it: the
 * plugin's frame registered it with `exports.onSend(id, fn)` for a
 * destination its manifest declares. The handlers (./handlers-network.ts)
 * write here; the dialog (editor/PluginSendButtons.tsx) reads and subscribes.
 *
 * This file imports nothing that runs, like ./status.ts: where there is no
 * broker the list is empty.
 *
 * `getPluginExportDestinations` answers the same array until the list
 * changes, so it can be handed to `useSyncExternalStore` as it is.
 */
import type { PluginSendAnswer } from "./network";

export interface PluginExportDestination {
	/** `<plugin id>:<destination id>`. */
	key: string;
	pluginId: string;
	pluginName: string;
	id: string;
	/** From the plugin's manifest. */
	label: string;
	/** Hand the plugin a handle for this file and wait for its answer. Never rejects. */
	send(blob: Blob, filename: string): Promise<PluginSendAnswer>;
}

const EMPTY: readonly PluginExportDestination[] = Object.freeze([]);
let destinations: readonly PluginExportDestination[] = EMPTY;
const listeners = new Set<() => void>();

function set(next: PluginExportDestination[]): void {
	destinations = next.length ? next : EMPTY;
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

export function subscribePluginExportDestinations(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function getPluginExportDestinations(): readonly PluginExportDestination[] {
	return destinations;
}

/** A plugin's frame registered (again) a function for one of its destinations. */
export function addPluginExportDestination(destination: PluginExportDestination): void {
	set([...destinations.filter((d) => d.key !== destination.key), destination].sort((a, b) => (a.key < b.key ? -1 : 1)));
}

/** A plugin's frame closed: its rows go. `owner` is the `send` functions' own mark, so a newer frame's rows stay. */
export function dropPluginExportDestinations(pluginId: string, sends?: ReadonlySet<PluginExportDestination["send"]>): void {
	const kept = destinations.filter((d) => d.pluginId !== pluginId || (sends !== undefined && !sends.has(d.send)));
	if (kept.length !== destinations.length) set(kept);
}
