/**
 * The parts of the editor a plugin has hidden or taken the place of.
 *
 * A plugin with the `ui.builtins` grant may hide built-in parts of the
 * editor, or put its own panel where one of them was. The broker
 * (./broker.ts) works out which parts are hidden now, from the plugins that
 * are switched on, and writes them here; the layout reads them and leaves
 * those parts out. Switching the plugin off, or taking the grant back, puts
 * them back at once.
 *
 * A part is named `<family>.<id>`:
 * - `panel.<id>`: a side panel (the ids in editor/builtin-parts.ts);
 * - `rail.<id>`: a section of the rail (lib/rail/sections.ts);
 * - `settings.<id>`: a tab of the Settings dialog.
 *
 * This file imports nothing that runs, like ./panel.ts: where there is no
 * broker nothing is ever hidden.
 *
 * It holds the set and knows no part id. Which parts exist, which can never
 * be hidden and how a layout must ask are editor/builtin-parts.ts (the seam's
 * header is there; index: docs/PLUGGABLE-SEAMS.md). Which parts a plugin
 * hides now is `pluginHiddenParts` in lib/desktop/plugin-manifest.ts. The
 * broker is the only writer (`setHiddenBuiltins`).
 */
import { useSyncExternalStore } from "react";

const EMPTY: ReadonlySet<string> = new Set();
let hidden: ReadonlySet<string> = EMPTY;
const listeners = new Set<() => void>();

export function subscribeHiddenBuiltins(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/** The same object until it changes, so it can be handed to `useSyncExternalStore`. */
export function getHiddenBuiltins(): ReadonlySet<string> {
	return hidden;
}

export function isBuiltinHidden(part: string): boolean {
	return hidden.has(part);
}

/** The broker says which parts are hidden now. */
export function setHiddenBuiltins(parts: Iterable<string>): void {
	const next = new Set(parts);
	if (next.size === hidden.size && [...next].every((part) => hidden.has(part))) return;
	hidden = next.size ? next : EMPTY;
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

/** Whether a plugin has hidden this part. For the layout. */
export function useBuiltinHidden(part: string): boolean {
	return useSyncExternalStore(
		subscribeHiddenBuiltins,
		() => hidden.has(part),
		() => false,
	);
}

/** Every hidden part. For a list drawn from a registry. */
export function useHiddenBuiltins(): ReadonlySet<string> {
	return useSyncExternalStore(subscribeHiddenBuiltins, getHiddenBuiltins, () => EMPTY);
}
